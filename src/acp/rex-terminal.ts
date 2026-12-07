/**
 * rex 终端后端：复用本机 Rex 的持久 terminal block。
 *
 * Rex 1.0.1 没有终端字节流出口，这里每个 DSH 终端跑一个 rex do 桥接进程
 * （见 rex-bridge.ts）：进程内轮询 format vt 快照，内容变了才吐一帧；本模块把
 * 快照转成 xterm 增量补丁喂给宿主屏幕缓冲，输入经命名管道写回块里。上层仍
 * 消费 TerminalHandle，因此 xterm、SSE、链接/选择/复制全部复用。
 *
 * 映射关系（与 herdr 一致）：
 *   - DSH 工作区 cwd ↔ Rex session：根终端块的 cwd 相同就复用，否则新建；
 *   - 一个 Agent ↔ 一个独立窗口里的 terminal block，标签带稳定短哈希，
 *     reload 后仍能找回、关闭；
 *   - Agent 退出后：桥接先把最终画面和退出码带回 DSH（那边保留最终画面、显示
 *     「会话已结束」），随即关掉 Rex 里的页签；桥接没关成时宿主按标签补关。
 *
 * Rex server 是用户唯一的 server：这里绝不 autostart，未运行就报错，由上层
 * 回落 herdr / 内置 PTY。
 *
 * @module dsh-plugin-zn-agent-client/acp/rex-terminal
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, constants as FS_CONSTANTS, openSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { herdrTerminalTabLabel, herdrTerminalTabSuffix } from './herdr-terminal.ts'
import { BridgeFrameReader, REX_BRIDGE_LUA, REX_SCOUT_LUA } from './rex-bridge.ts'
import type { RexBridgeConfig, RexBridgeEvent } from './rex-bridge.ts'
import { buildFullPatch, buildVtPatch, parseVtSnapshot } from './rex-vt.ts'
import type { VtPatch, VtSnapshot } from './rex-vt.ts'
import type {
  TerminalBackend,
  TerminalBackendLaunch,
  TerminalBackendOpen,
  TerminalHandle,
  TerminalHandleListener,
} from './cli-terminal.ts'

/** 与 herdr tab 同一个标签格式，两边的 isOwnedBy 判定因此互通用。 */
const LABEL_PREFIX = 'DSH · '
const COMMAND_TIMEOUT_MS = 10_000
const READY_TIMEOUT_MS = 6_000
const MAX_BUFFER_BYTES = 4 * 1024 * 1024
const FIFO_OPEN_ATTEMPTS = 400
const FIFO_OPEN_RETRY_MS = 15
/** 桥接不听 SIGTERM 时多久升级成 SIGKILL；收尾清理管道前最多等它这么久再加余量。 */
const BRIDGE_FORCE_KILL_MS = 1_000
const BRIDGE_EXIT_WAIT_MS = 3_000
/** 增量补丁之后定期整屏重放：清掉镜像可能累积的偏差。 */
const FULL_PATCH_EVERY = 240
const FULL_PATCH_AFTER_MS = 120_000
/** 桥接异常退出后的重连退避；用尽才判定终端失败。 */
const RESTART_DELAYS_MS = [500, 1000, 2000]

export interface CommandResult {
  stdout: string
  stderr: string
}

export interface RexExecOptions {
  env?: NodeJS.ProcessEnv
  timeout?: number
  maxBuffer?: number
}

export type RexExecFile = (file: string, args: string[], options: RexExecOptions) => Promise<CommandResult>
export type RexSpawn = (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ChildProcess

export interface RexTerminalBackendOptions {
  /** rex 可执行文件；缺省从宿主 PATH、再从默认安装位置找。 */
  executable?: string
  /** 进程环境（单测/探针可替换）。 */
  env?: NodeJS.ProcessEnv
  /** 经宿主登录 shell 解析 bare command，避免 GUI PATH 缺少用户安装目录。 */
  resolveExecutable?: (candidate: string) => Promise<string>
  readyTimeoutMs?: number
  diagnostic?: (message: string) => void
  /** 单测注入点：执行一次性命令、起桥接进程、建命名管道。 */
  execFile?: RexExecFile
  spawn?: RexSpawn
  mkfifo?: (path: string) => Promise<void>
  /** 桥接命名管道所在的父目录（每个终端一个子目录）；缺省是系统临时目录。 */
  fifoDir?: string
}

interface RexSession {
  id: string
  label: string
  created: boolean
}

interface ScoutSession {
  session_id: string
  label?: string
  cwd?: string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function trimDiagnostic(text: string): string {
  return text.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 600)
}

/** 将 /tmp 与 /private/tmp 等等价路径归一，作为 DSH ↔ Rex 会话身份。 */
async function canonicalPath(value: string): Promise<string> {
  const absolute = resolve(value)
  try {
    return await fsp.realpath(absolute)
  } catch {
    return absolute
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await fsp.access(path, FS_CONSTANTS.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 非阻塞地开关一次写端：卡在 open() 上等写端的 cat 立刻读到 EOF 退出；
 * 没有读端时得到 ENXIO，忽略。两次系统调用，不占事件循环。
 */
function flushFifo(path: string): void {
  let descriptor: number
  try {
    descriptor = openSync(path, FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_NONBLOCK)
  } catch {
    return
  }
  try {
    closeSync(descriptor)
  } catch {
    // 已经关了。
  }
}

function defaultInstallPath(): string {
  // rex 不在 PATH 里：Rex 应用自带的 RexServer 包里才有 CLI。
  return join(homedir(), 'Library', 'Application Support', 'com.superlogical.rex', 'RexServer', 'Versions', 'Current', 'Rex Server.app', 'Contents', 'MacOS', 'rex')
}

async function findOnPath(command: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')
  const dirs = (entry?.[1] ?? '').split(delimiter).filter((item) => item !== '')
  for (const dir of dirs) {
    const candidate = join(dir, command)
    if (await isExecutable(candidate)) return candidate
  }
  return null
}

const defaultExecFile: RexExecFile = (file, args, options) => new Promise((resolvePromise, reject) => {
  execFile(file, args, {
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
  }, (error, stdout, stderr) => {
    if (error) {
      const detail = trimDiagnostic(stderr)
      reject(new Error(detail === '' ? error.message : detail))
    } else {
      resolvePromise({ stdout, stderr })
    }
  })
})

const defaultSpawn: RexSpawn = (file, args, options) => spawn(file, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'] })

const defaultMkfifo = (path: string): Promise<void> => new Promise((resolvePromise, reject) => {
  execFile('mkfifo', ['-m', '600', path], (error, _stdout, stderr) => {
    if (error) reject(new Error(trimDiagnostic(stderr) || error.message))
    else resolvePromise()
  })
})

/** 把 vt 快照转成喂给宿主终端仿真的补丁；没有增量能力时每帧整屏重放。 */
export class RexMirror {
  private prev: VtSnapshot | null = null
  private deltas = 0
  private lastFullAt = 0
  private readonly now: () => number
  private readonly incremental: boolean

  constructor(incremental: boolean, now?: () => number) {
    this.incremental = incremental
    this.now = now ?? (() => Date.now())
    this.lastFullAt = this.now()
  }

  /** 源头重新 attach 之后行号不再连续：下一帧必须整屏。 */
  reset(): void {
    this.prev = null
  }

  convert(content: string, cols: number, rows: number, alt: boolean, trimmed: boolean, cursorVisible: boolean, modes = ''): string {
    if (cols <= 0 || rows <= 0) return ''
    const next = parseVtSnapshot(content, cols, rows, alt, trimmed, cursorVisible, modes)
    let patch: VtPatch
    const stale = this.deltas >= FULL_PATCH_EVERY || this.now() - this.lastFullAt >= FULL_PATCH_AFTER_MS
    if (!this.incremental || stale) {
      patch = buildFullPatch(next, this.prev)
    } else {
      patch = buildVtPatch(this.prev, next)
    }
    this.prev = next
    if (patch.kind === 'full') {
      this.deltas = 0
      this.lastFullAt = this.now()
    } else {
      this.deltas += 1
    }
    return patch.data
  }
}

/**
 * 命名管道写端，跟桥接进程同生同灭：
 * - 桥接一起来就在后台打开写端。读端是桥接里的 cat，它没起来时 macOS 的 open 报 ENXIO，
 *   要重试到它出现——先有写端，cat 就不会长期卡在 open() 里。
 * - 桥接一走就关写端：cat 读到 EOF 随即退出，不留孤儿进程，重连后也不会有两只 cat 抢读。
 * - 非阻塞写遇到管道满（EAGAIN）要重试。
 */
class FifoWriter {
  private handle: FileHandle | null = null
  private opening: Promise<FileHandle> | null = null
  private generation = 0
  private tail: Promise<unknown> = Promise.resolve()
  private readonly path: string
  private readonly alive: () => boolean

  constructor(path: string, alive: () => boolean) {
    this.path = path
    this.alive = alive
  }

  /** 开始（或重新开始）在后台打开写端；已经有写端时立即返回。 */
  ensureOpen(): Promise<FileHandle> {
    if (this.handle !== null) return Promise.resolve(this.handle)
    if (this.opening !== null) return this.opening
    const opening = this.open(++this.generation)
    this.opening = opening
    // 打开失败不缓存：下一次写入重新尝试。
    void opening.catch(() => {
      if (this.opening === opening) this.opening = null
    })
    return opening
  }

  write(line: string): Promise<void> {
    const run = this.tail.then(async () => {
      const target = await this.ensureOpen()
      await this.writeNow(target, line)
    })
    this.tail = run.catch(() => {})
    return run
  }

  close(): void {
    this.generation += 1
    this.opening = null
    const handle = this.handle
    this.handle = null
    if (handle !== null) void handle.close().catch(() => {})
  }

  // 每一轮重试都核对代数：close() 之后再打开的写端必须立刻关掉，否则它会一直占着管道，
  // 以后桥接里的 cat 就永远读不到 EOF。
  private async open(generation: number): Promise<FileHandle> {
    for (let attempt = 0; attempt < FIFO_OPEN_ATTEMPTS; attempt += 1) {
      if (generation !== this.generation || !this.alive()) throw new Error('rex 桥接已断开')
      let handle: FileHandle
      try {
        handle = await fsp.open(this.path, FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_NONBLOCK)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error
        await delay(FIFO_OPEN_RETRY_MS)
        continue
      }
      if (generation !== this.generation) {
        void handle.close().catch(() => {})
        throw new Error('rex 桥接已断开')
      }
      this.handle = handle
      return handle
    }
    throw new Error('等待 rex 桥接读取输入超时')
  }

  private async writeNow(target: FileHandle, line: string): Promise<void> {
    let buffer = Buffer.from(line, 'utf8')
    for (;;) {
      if (!this.alive() || this.handle !== target) throw new Error('rex 桥接已断开')
      try {
        const result = await target.write(buffer)
        buffer = buffer.subarray(result.bytesWritten)
        if (buffer.length === 0) return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EAGAIN') {
          await delay(10)
          continue
        }
        if (code === 'EPIPE') throw new Error('rex 桥接已断开')
        throw error
      }
    }
  }
}

export interface RexBridgeReady {
  blockId: string
  created: boolean
  cols: number
  rows: number
}

export interface RexBridgeHandleOptions {
  executable: string
  config: RexBridgeConfig
  env: NodeJS.ProcessEnv
  /** 宿主屏幕缓冲是真终端仿真时才喂增量补丁。 */
  incremental: boolean
  spawn: RexSpawn
  /** 桥接已经不在时按标签直接关块的兜底。 */
  closeBlock: () => Promise<void>
  onFinal: () => void
  onWarn?: (message: string) => void
  now?: () => number
  restartDelaysMs?: readonly number[]
}

type FinishKind = 'exited' | 'closed' | 'detached' | 'failed'

/** 单个桥接进程的 TerminalHandle 适配：stdout 帧 → 屏幕补丁，命名管道 → 输入。 */
export class RexBridgeHandle implements TerminalHandle {
  readonly output: AsyncIterable<string>
  readonly done: Promise<{ exitCode?: number } | void>
  readonly ready: Promise<RexBridgeReady>
  /** 收尾（桥接退出、管道删除、onFinal 调用）全部完成；测试与 dispose 等它，才不会留下临时目录。 */
  readonly settled: Promise<void>
  running = true

  private readonly chunks: string[] = []
  private chunkEnded = false
  private wake: (() => void) | null = null
  private listener: TerminalHandleListener | null = null
  private readonly mirror: RexMirror
  private readonly fifo: FifoWriter
  private readonly restartDelays: readonly number[]
  private child: ChildProcess | null = null
  private bridgeExited: Promise<void> = Promise.resolve()
  private stderrTail = ''
  private blockId: string | null = null
  private geometry = { cols: 0, rows: 0 }
  private everReady = false
  private closedBySelf = false
  private finish: FinishKind | null = null
  private disposed = false
  private cleaned = false
  private restartTimer: NodeJS.Timeout | null = null
  private restarts = 0
  private resolveDone!: (value: { exitCode?: number } | void) => void
  private rejectDone!: (reason: unknown) => void
  private resolveReady!: (value: RexBridgeReady) => void
  private rejectReady!: (reason: unknown) => void
  private resolveSettled!: () => void

  private readonly options: RexBridgeHandleOptions

  constructor(options: RexBridgeHandleOptions) {
    this.options = options
    this.output = this.iterate()
    this.done = new Promise((resolveDone, rejectDone) => {
      this.resolveDone = resolveDone
      this.rejectDone = rejectDone
    })
    // done 的拒绝一定是先经 waitReady / consume 之外的时刻发生的：先挂一个空处理器，
    // 免得在没人 await 的窗口里变成 unhandled rejection。
    void this.done.catch(() => {})
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.resolveReady = resolveReady
      this.rejectReady = rejectReady
    })
    this.settled = new Promise((resolveSettled) => {
      this.resolveSettled = resolveSettled
    })
    this.mirror = new RexMirror(options.incremental, options.now)
    this.fifo = new FifoWriter(options.config.fifo, () => this.child !== null)
    this.restartDelays = options.restartDelaysMs ?? RESTART_DELAYS_MS
    this.spawnBridge()
  }

  get id(): string {
    return this.blockId ?? ''
  }

  async write(data: string): Promise<void> {
    await this.command({ op: 'write', data })
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.command({ op: 'resize', cols, rows })
  }

  setListener(listener: TerminalHandleListener): void {
    this.listener = listener
    if (this.geometry.cols > 0) listener.geometry(this.geometry.cols, this.geometry.rows)
  }

  /** Agent 还在跑时要连块一起关掉。 */
  terminate(): Promise<void> {
    return this.shutdown()
  }

  /** Agent 已退出后的兜底：桥接没能自己关掉页签时，按标签把块回收。 */
  release(): Promise<void> {
    return this.shutdown()
  }

  /** reload / 控制器销毁：只断开镜像，Agent 与块都保留。 */
  detach(): void {
    if (this.finish === 'detached') return
    this.disposed = true
    this.clearRestart()
    this.end('detached', {})
    this.killBridge()
    this.cleanup()
  }

  /** 首帧之前的就绪等待；桥接先死或超时都在这里失败。 */
  async waitReady(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('等待 rex 桥接就绪超时：' + this.stderrTail.trim())), timeoutMs)
    })
    const premature = this.done.then(() => {
      throw new Error('rex 桥接在就绪前退出：' + this.stderrTail.trim())
    })
    try {
      await Promise.race([this.ready, premature, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async *iterate(): AsyncIterable<string> {
    for (;;) {
      while (this.chunks.length > 0) yield this.chunks.shift() as string
      if (this.chunkEnded) return
      await new Promise<void>((wake) => {
        this.wake = wake
      })
    }
  }

  private notify(): void {
    const wake = this.wake
    this.wake = null
    if (wake !== null) wake()
  }

  private push(text: string): void {
    this.chunks.push(text)
    this.notify()
  }

  private async command(payload: Record<string, unknown>): Promise<void> {
    if (this.child === null || this.restartTimer !== null) throw new Error('rex 桥接未连接')
    await this.fifo.write(JSON.stringify(payload) + '\n')
  }

  private spawnBridge(): void {
    const base = this.options.config
    // 重连时只认已知块 id，绝不新建窗口。
    const config: RexBridgeConfig = this.blockId === null
      ? base
      : { session: base.session, block: this.blockId, fifo: base.fifo }
    const child = this.options.spawn(this.options.executable, ['--autostart=false', 'do', '-s', base.session, '-e', REX_BRIDGE_LUA], {
      env: { ...this.options.env, ZN_REX_BRIDGE_CONFIG: JSON.stringify(config) },
    })
    this.child = child
    // 写端先于输入就位：桥接里的 cat 一起来就能接通，不会卡在 open() 里等着。
    void this.fifo.ensureOpen().catch(() => {})
    const reader = new BridgeFrameReader()
    let settled = false
    child.stdout?.on('data', (chunk: Buffer) => {
      let events: RexBridgeEvent[]
      try {
        events = reader.push(chunk)
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
        return
      }
      for (const event of events) this.onEvent(event)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-1500)
    })
    const settle = (error: Error | null, code: number | null, signal: string | null): void => {
      if (settled) return
      settled = true
      this.onBridgeClosed(child, error, code, signal)
    }
    child.on('error', (error) => settle(error, null, null))
    // close 而不是 exit：保证 stdout 里已缓冲的最后一帧先被读完。
    child.on('close', (code, signal) => settle(null, code, signal))
    // 收尾删管道前要等的是「进程确实没了」：死掉的桥接不可能再起一只 cat。
    this.bridgeExited = new Promise((resolveExited) => {
      child.once('close', () => resolveExited())
      child.once('error', () => resolveExited())
    })
  }

  private onEvent(event: RexBridgeEvent): void {
    if (event === null || typeof event !== 'object') return
    if (this.finish === 'failed' || this.finish === 'detached') return
    // 正在关闭（terminate / release）时只关心一件事：桥接自己把块关掉了。它关了就不必再按标签兜底关块。
    if (this.disposed && event.type !== 'closed') return
    const cols = typeof event.cols === 'number' ? event.cols : 0
    const rows = typeof event.rows === 'number' ? event.rows : 0
    switch (event.type) {
      case 'ready': {
        this.everReady = true
        this.restarts = 0
        if (typeof event.block_id === 'string') this.blockId = event.block_id
        this.applyGeometry(cols, rows)
        this.resolveReady({
          blockId: this.blockId ?? '',
          created: event.created === true,
          cols: this.geometry.cols,
          rows: this.geometry.rows,
        })
        break
      }
      case 'geometry':
        this.applyGeometry(cols, rows)
        break
      case 'frame': {
        this.applyGeometry(cols, rows)
        const data = this.mirror.convert(
          event.content ?? '',
          this.geometry.cols,
          this.geometry.rows,
          event.alt === true,
          event.trimmed === true,
          event.visible !== false,
          event.modes ?? '',
        )
        if (data !== '') this.push(data)
        break
      }
      case 'exited': {
        this.running = false
        const code = typeof event.exit_code === 'number' && event.exit_code >= 0 ? event.exit_code : undefined
        this.end('exited', code === undefined ? {} : { exitCode: code })
        break
      }
      case 'closed':
        if (event.by === 'self') this.closedBySelf = true
        this.running = false
        this.end('closed', {})
        break
      case 'error':
        if (this.everReady) {
          // 块或会话已经不在了（被用户在 Rex 里关掉、server 重启过）。
          this.note('rex 桥接连不上原来的块（' + (event.where ?? '') + '）：' + (event.error ?? ''))
          this.running = false
          this.end('closed', {})
        } else {
          this.fail(new Error('rex 桥接启动失败（' + (event.where ?? '') + '）：' + (event.error ?? '未知错误')))
        }
        break
      case 'warn':
        this.note('rex 桥接（' + (event.where ?? '') + '）：' + (event.error ?? ''))
        break
      default:
        break
    }
  }

  /** 远端实际几何：必须在随后的补丁之前同步告知宿主，补丁才按新几何落地。 */
  private applyGeometry(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0 || (cols === this.geometry.cols && rows === this.geometry.rows)) return
    this.geometry = { cols, rows }
    this.listener?.geometry(cols, rows)
  }

  private end(kind: Exclude<FinishKind, 'failed'>, value: { exitCode?: number }): void {
    if (this.finish !== null) return
    this.finish = kind
    this.chunkEnded = true
    this.notify()
    this.resolveDone(value)
  }

  private fail(error: Error): void {
    if (this.finish !== null) return
    this.finish = 'failed'
    this.disposed = true
    this.chunkEnded = true
    this.notify()
    this.rejectDone(error)
    this.rejectReady(error)
    this.killBridge()
    this.cleanup()
  }

  private note(message: string): void {
    this.options.onWarn?.(message)
  }

  private clearRestart(): void {
    if (this.restartTimer === null) return
    clearTimeout(this.restartTimer)
    this.restartTimer = null
  }

  private onBridgeClosed(child: ChildProcess, error: Error | null, code: number | null, signal: string | null): void {
    if (child !== this.child) return
    this.child = null
    // 桥接走了就关写端：它的 cat 读到 EOF 退出，重连后不会有两只 cat 抢同一根管道。
    this.fifo.close()
    if (this.disposed || this.finish !== null) {
      void this.finishWithoutBridge()
      return
    }
    const reason = 'rex 桥接异常退出（code=' + String(code) + ', signal=' + String(signal)
      + (error === null ? '' : ', error=' + error.message) + '）：' + trimDiagnostic(this.stderrTail)
    const backoff = this.restartDelays[this.restarts]
    if (error !== null || backoff === undefined) {
      this.fail(new Error(reason))
      return
    }
    this.restarts += 1
    this.note(reason + '，' + String(backoff) + 'ms 后重连')
    this.mirror.reset()
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.disposed) this.spawnBridge()
    }, backoff)
  }

  private killBridge(): void {
    const child = this.child
    this.child = null
    if (child === null) return
    try {
      child.kill('SIGTERM')
    } catch {
      // 已退出。
    }
    const force = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } catch {
        // 已退出。
      }
    }, BRIDGE_FORCE_KILL_MS)
    force.unref()
  }

  private waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolvePromise) => {
      const timer = setTimeout(resolvePromise, timeoutMs)
      child.once('close', () => {
        clearTimeout(timer)
        resolvePromise()
      })
    })
  }

  /** 让桥接自己关块并退出；桥接不配合时按标签兜底关块，最后才杀进程。 */
  private async shutdown(): Promise<void> {
    if (this.finish === 'detached') return
    this.disposed = true
    this.clearRestart()
    const child = this.child
    if (child !== null) {
      await this.fifo.write(JSON.stringify({ op: 'close' }) + '\n').catch(() => {})
      await this.waitForExit(child, 3000)
    }
    if (this.blockId !== null && !this.closedBySelf) await this.options.closeBlock()
    this.running = false
    this.end('closed', {})
    this.killBridge()
    this.cleanup()
  }

  /**
   * 桥接进程已经退出后的收尾。Agent 已退出、桥接却没确认把页签关掉（关块失败，或 exited 之后
   * 桥接先崩了）：按稳定标签补关，Rex 里不留一个空页签。
   */
  private async finishWithoutBridge(): Promise<void> {
    if (this.finish === 'exited' && !this.closedBySelf && this.blockId !== null) {
      await this.options.closeBlock().catch(() => {})
    }
    this.cleanup()
  }

  private cleanup(): void {
    if (this.cleaned) return
    this.cleaned = true
    this.fifo.close()
    const finished = this.removePipe().catch(() => {}).then(() => this.options.onFinal())
    void finished.then(() => this.resolveSettled(), () => this.resolveSettled())
  }

  /**
   * 删掉命名管道，不留孤儿：
   * 1. 先等桥接进程确实退掉——它还活着就可能再起一只 cat；
   * 2. 非阻塞地开关一次写端，把卡在 open() 上等写端的 cat 放走（它读到 EOF 就退出）；
   * 3. 最后才删管道。顺序不能反：先删了，卡着的 cat 就永远等不到写端。
   */
  private async removePipe(): Promise<void> {
    const path = this.options.config.fifo
    await Promise.race([this.bridgeExited, delay(BRIDGE_EXIT_WAIT_MS)])
    flushFifo(path)
    await fsp.rm(path, { force: true }).catch(() => {})
  }
}

export class RexTerminalBackend implements TerminalBackend {
  readonly name = 'rex' as const

  private readonly executable: string
  private readonly env: NodeJS.ProcessEnv
  private readonly resolveExecutable: ((candidate: string) => Promise<string>) | undefined
  private readonly diagnostic: (message: string) => void
  private readonly readyTimeoutMs: number
  private readonly execFile: RexExecFile
  private readonly spawn: RexSpawn
  private readonly mkfifo: (path: string) => Promise<void>
  private readonly fifoDir: string
  private resolved: string | null = null
  private readonly handles = new Set<RexBridgeHandle>()
  /** 起过但还没收尾完的句柄：dispose 要等它们的临时目录删干净。 */
  private readonly draining = new Set<RexBridgeHandle>()
  private readonly locks = new Map<string, Promise<void>>()
  private disposed = false

  constructor(options: RexTerminalBackendOptions = {}) {
    this.executable = options.executable ?? 'rex'
    this.env = options.env ?? process.env
    this.resolveExecutable = options.resolveExecutable
    this.diagnostic = options.diagnostic ?? (() => {})
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
    this.execFile = options.execFile ?? defaultExecFile
    this.spawn = options.spawn ?? defaultSpawn
    this.mkfifo = options.mkfifo ?? defaultMkfifo
    this.fifoDir = options.fifoDir ?? tmpdir()
  }

  async open(spec: TerminalBackendLaunch): Promise<TerminalBackendOpen> {
    this.assertActive()
    if (process.platform === 'win32') throw new Error('rex 后端只支持 macOS / Linux（需要命名管道）')
    const executable = await this.ensureAvailable()
    await this.ensureServer()
    const session = await this.resolveSession(spec.cwd)
    this.assertActive()
    const label = herdrTerminalTabLabel(spec.id, spec.displayName)
    const fifo = await this.createFifo()
    const handle = new RexBridgeHandle({
      executable,
      config: {
        session: session.id,
        find: label,
        fifo,
        create: {
          window_label: label,
          label,
          replace: !spec.reuse,
          options: {
            command: spec.argv,
            cwd: spec.cwd,
            env: spec.env,
            // Agent 自己就是交互式登录 shell（zsh -il -c …），不必再套一层 rex-login。
            login: false,
            size: { columns: spec.cols, rows: spec.rows },
            // keep-open：Rex 不在 Agent 退出时自己收块，桥接才能读到最终画面和退出码；读完由桥接关掉页签。
            exit: { on_completion: false },
          },
        },
      },
      env: this.env,
      incremental: spec.incremental === true,
      spawn: this.spawn,
      closeBlock: async () => {
        try {
          await this.scout({ op: 'close', label })
        } catch (error) {
          this.diagnostic('rex 兜底关块失败：' + errorText(error))
        }
      },
      onFinal: () => {
        this.handles.delete(handle)
        void fsp.rm(dirname(fifo), { recursive: true, force: true }).catch(() => {})
      },
      onWarn: (message) => this.diagnostic(message),
    })
    this.handles.add(handle)
    this.draining.add(handle)
    void handle.settled.then(() => {
      this.draining.delete(handle)
    })
    try {
      await handle.waitReady(this.readyTimeoutMs)
    } catch (error) {
      handle.detach()
      throw error
    }
    this.assertActive()
    return {
      handle,
      detail: 'rex · session ' + session.label + ' · block ' + handle.id + (session.created ? ' · 新建会话' : ''),
    }
  }

  /** reload 后尚未 attach 也能显式关闭自己的块；只按标签扫描，绝不创建。 */
  async closeOwned(terminalId: string): Promise<boolean> {
    if (this.disposed) return false
    try {
      await this.ensureAvailable()
      await this.ensureServer()
      const result = await this.scout({ op: 'close', prefix: LABEL_PREFIX, suffix: ' · ' + herdrTerminalTabSuffix(terminalId) })
      return Number(result.count ?? 0) > 0
    } catch (error) {
      this.diagnostic('关闭 rex 终端前探测失败：' + errorText(error))
      return false
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const handle of [...this.handles]) handle.detach()
    this.handles.clear()
    // 等句柄收尾完（桥接退出、管道删除）再返回；桥接不听 SIGTERM 时最多等 SIGKILL 那一下。
    const pending = [...this.draining]
    if (pending.length === 0) return
    await Promise.race([Promise.all(pending.map((handle) => handle.settled)), delay(BRIDGE_EXIT_WAIT_MS + BRIDGE_FORCE_KILL_MS)])
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('rex 后端已关闭')
  }

  private async withLock<T>(key: string, op: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const run = previous.then(op)
    const tracked = run.then(() => {}, () => {})
    this.locks.set(key, tracked)
    try {
      return await run
    } finally {
      if (this.locks.get(key) === tracked) this.locks.delete(key)
    }
  }

  private async run(args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<CommandResult> {
    return this.execFile(await this.ensureAvailable(), ['--autostart=false', ...args], {
      env: this.env,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
    })
  }

  /** 定位可执行文件并确认它是 rex；失败统一抛错，由上层回落其它后端。 */
  private async ensureAvailable(): Promise<string> {
    if (this.resolved !== null) return this.resolved
    try {
      const located = await this.locate()
      const result = await this.execFile(located, ['--autostart=false', 'version'], { env: this.env, timeout: 2500 })
      if (!/\brex\b/i.test(result.stdout + result.stderr)) throw new Error('版本输出不像 rex：' + trimDiagnostic(result.stdout))
      this.resolved = located
      return located
    } catch (error) {
      this.resolved = null
      throw new Error('未检测到可用的 rex CLI：' + errorText(error))
    }
  }

  private async locate(): Promise<string> {
    let candidate = this.executable
    if (!/[\\/]/.test(candidate) && this.resolveExecutable !== undefined) {
      try {
        const resolved = await this.resolveExecutable(candidate)
        if (resolved !== '') candidate = resolved
      } catch {
        // 继续用 PATH 与默认安装位置探测。
      }
    }
    if (!/[\\/]/.test(candidate)) {
      candidate = (await findOnPath(candidate, this.env)) ?? defaultInstallPath()
    }
    if (!(await isExecutable(candidate))) {
      throw new Error('未找到 rex 命令（请先安装 Rex：https://www.superlogical.com/rex，或用 ZN_AGENT_REX_BIN 指定可执行文件）：' + candidate)
    }
    return candidate
  }

  /** Rex server 是用户唯一的 server：只探测，绝不 autostart。 */
  private async ensureServer(): Promise<void> {
    try {
      const result = await this.run(['ls', '--json'], 3000)
      JSON.parse(result.stdout)
    } catch (error) {
      throw new Error('Rex server 未运行（请先打开 Rex 应用）：' + errorText(error))
    }
  }

  private async scout(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await this.execFile(await this.ensureAvailable(), ['--autostart=false', 'do', '-e', REX_SCOUT_LUA], {
      env: { ...this.env, ZN_REX_SCOUT_CONFIG: JSON.stringify(config) },
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
    })
    // rex do 可能在脚本返回值后再打印一行；取最后一个带 type 的 JSON 对象。
    const lines = result.stdout.split('\n').filter((line) => line.trim() !== '')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (line === undefined) continue
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value === 'object' && value !== null && 'type' in value) return value as Record<string, unknown>
      } catch {
        // 不是 JSON，继续往前找。
      }
    }
    throw new Error('rex 会话探测没有输出：' + trimDiagnostic(result.stderr || result.stdout))
  }

  /** DSH 工作区 cwd ↔ Rex session：根终端块 cwd 相同就复用，否则新建一个。 */
  private resolveSession(cwd: string): Promise<RexSession> {
    const canonical = resolve(cwd)
    return this.withLock(canonical, async () => {
      this.assertActive()
      const payload = await this.scout({ op: 'scout' })
      const sessions = Array.isArray(payload.sessions) ? (payload.sessions as unknown[]) : []
      const wanted = await canonicalPath(canonical)
      for (const item of sessions) {
        const entry = item as Partial<ScoutSession> | null
        if (entry === null || typeof entry.session_id !== 'string' || typeof entry.cwd !== 'string') continue
        if (await canonicalPath(entry.cwd) === wanted) {
          return { id: entry.session_id, label: entry.label ?? basename(canonical), created: false }
        }
      }
      this.assertActive()
      const label = basename(canonical) || 'dsh'
      const created = await this.run(['new', label, '--cwd', canonical, '--json'])
      let sessionId: unknown
      try {
        sessionId = (JSON.parse(created.stdout) as { session_id?: unknown }).session_id
      } catch {
        sessionId = undefined
      }
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('rex new 没有返回 session_id：' + trimDiagnostic(created.stdout + created.stderr))
      }
      return { id: sessionId, label, created: true }
    })
  }

  private async createFifo(): Promise<string> {
    const dir = await fsp.mkdtemp(join(this.fifoDir, 'zn-rex-'))
    const fifo = join(dir, 'bridge.fifo')
    try {
      await this.mkfifo(fifo)
    } catch (error) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    return fifo
  }
}

