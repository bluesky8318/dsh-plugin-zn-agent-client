// @vitest-environment jsdom
/**
 * 真实 Rex 集成（ZN_REX_LIVE=1 才运行）。
 *
 * 始终打到一个测试自己拉起的隔离 rex server（REX_SERVER=unix:///tmp/zn-rex-live-<pid>.sock）：
 * 会话、窗口、块只出现在隔离 server 里，结束即销毁，绝不连用户正在用的 Rex。
 * 屏幕断言来自真实 @xterm/xterm 渲染桥接补丁后的缓冲区，不依赖测试自己写的终端模型。
 *
 * 运行：ZN_REX_LIVE=1 pnpm vitest run tests/rex-live.spec.ts（可用 ZN_REX_BIN 指定 rex CLI）。
 */
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { Terminal } from '@xterm/xterm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildAgentShellLaunch } from '../src/acp/cli-terminal.ts'
import { CliTerminalController } from '../src/acp/cli-terminal.ts'
import type { TerminalHandle } from '../src/acp/cli-terminal.ts'
import { RexBridgeHandle, RexTerminalBackend } from '../src/acp/rex-terminal.ts'
import { isFullReplay } from '../src/acp/rex-vt.ts'

const live = process.env.ZN_REX_LIVE === '1'
const execFileAsync = promisify(execFile)
/** rex 不在 PATH 里：Rex 应用自带的 RexServer 包里才有 CLI。 */
const DEFAULT_REX = join(
  homedir(),
  'Library',
  'Application Support',
  'com.superlogical.rex',
  'RexServer',
  'Versions',
  'Current',
  'Rex Server.app',
  'Contents',
  'MacOS',
  'rex',
)
const executable = process.env.ZN_REX_BIN ?? DEFAULT_REX
const shell = process.env.ZN_REX_TEST_SHELL ?? '/bin/zsh'
/** 启动行：打印带环境变量与 cwd 的标记，再留一个交互 shell 接收后续输入。 */
const LAUNCH_LINE =
  'printf \'REX_OK:%s:%s\\n\' "$(echo "$ZN_TEST" | tr \' \' \'_\')" "$PWD"; exec /bin/zsh -f'
const diagnostics: string[] = []

type MirrorEvent = { kind: 'geometry'; cols: number; rows: number } | { kind: 'patch'; data: string }
interface SseFrame {
  type: string
  sequence?: number
  screen?: string
  data?: string
  cols?: number
  rows?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms)
  })
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs: number,
  mirror?: XtermMirror,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() >= deadline) {
      const tail = mirror === undefined ? '' : '\n缓冲区末尾：\n' + mirror.text().split('\n').slice(-30).join('\n') +
        '\n事件数=' + String(mirror.events.length) + '，镜像错误=' + mirror.error
      throw new Error('等待超时：' + what + tail + '\n诊断：' + diagnostics.join(' | '))
    }
    await sleep(15)
  }
}

async function within<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('等待超时：' + what)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 用真实 xterm 渲染桥接补丁；缓冲区就是断言依据。 */
class XtermMirror {
  readonly terminal: Terminal
  readonly events: MirrorEvent[] = []
  error = ''
  private drained: Promise<void> = Promise.resolve()
  private readonly host: HTMLDivElement

  constructor(handle: TerminalHandle) {
    this.terminal = new Terminal({ cols: 80, rows: 24, scrollback: 10_000 })
    this.host = document.createElement('div')
    document.body.appendChild(this.host)
    this.terminal.open(this.host)
    handle.setListener?.({
      geometry: (cols, rows) => {
        this.events.push({ kind: 'geometry', cols, rows })
        this.terminal.resize(cols, rows)
      },
    })
    void this.pump(handle)
  }

  patches(): string[] {
    return this.events.flatMap((event) => (event.kind === 'patch' ? [event.data] : []))
  }

  /** 等 xterm 把目前收到的补丁全部解释完。 */
  settle(): Promise<void> {
    return this.drained
  }

  /** 整个缓冲区（回滚 + 屏幕）。 */
  text(): string {
    const buffer = this.terminal.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buffer.length; i += 1) lines.push(buffer.getLine(i)?.translateToString() ?? '')
    return lines.join('\n')
  }

  dispose(): void {
    this.terminal.dispose()
    this.host.remove()
  }

  private async pump(handle: TerminalHandle): Promise<void> {
    if (handle.output === undefined) return
    try {
      for await (const chunk of handle.output) {
        const data = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        if (data === '') continue
        this.events.push({ kind: 'patch', data })
        await this.render(data)
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
    }
  }

  private render(data: string): Promise<void> {
    const next = this.drained.then(() => new Promise<void>((done) => {
      this.terminal.write(data, () => done())
    }))
    this.drained = next.catch(() => {})
    return next
  }
}

let server: ChildProcess | null = null
let sock = ''
let serverEnv: NodeJS.ProcessEnv = {}
let workDir = ''
let sessionLabel = ''
let sessionId = ''
let backends: RexTerminalBackend[] = []
let mirrors: XtermMirror[] = []
const seenSessions = new Set<string>()

/** 隔离 server 上的 rex CLI 调用；--autostart=false 保证永远不会拉起别的 server。 */
async function rex(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(executable, ['--autostart=false', ...args], { env: serverEnv, encoding: 'utf8' })
  return stdout
}

async function sessions(): Promise<Array<{ session_id: string; label?: string }>> {
  const parsed = JSON.parse(await rex(['ls', '--json'])) as { sessions?: Array<{ session_id: string; label?: string }> }
  return parsed.sessions ?? []
}

/** 测试会话里由 DSH 创建的块（标签以 DSH · 开头）。 */
async function dshBlocks(): Promise<Array<{ block_id: string; label: string }>> {
  const parsed = JSON.parse(await rex(['block', 'ls', '-s', sessionLabel, '--json'])) as {
    blocks?: Array<{ block_id: string; label: string }>
  }
  return (parsed.blocks ?? []).filter((item) => item.label.startsWith('DSH · '))
}

/**
 * 块的 last_exit（Agent 退出后 Rex 记在块上的退出信息）；没退出过返回 null。
 * 读的是桥接启动时「附着到已退出的块」用的同一个接口。
 */
async function lastExitOf(blockId: string): Promise<{ exit_code?: number } | null> {
  const code = [
    'local ok, proc = pcall(function()',
    '  return rex.block.call("com.superlogical.terminal", "process", { session_id = rex.json.decode(os.getenv("ZN_LIVE_SESSION")), block_id = rex.json.decode(os.getenv("ZN_LIVE_BLOCK")) })',
    'end)',
    'if not ok or type(proc) ~= "table" then return nil end',
    'return proc.last_exit or nil',
  ].join(' ')
  const { stdout } = await execFileAsync(executable, ['--autostart=false', 'do', '-s', sessionId, '-e', code], {
    env: { ...serverEnv, ZN_LIVE_SESSION: JSON.stringify(sessionId), ZN_LIVE_BLOCK: JSON.stringify(blockId) },
    encoding: 'utf8',
  })
  const text = stdout.trim()
  return text === '' || text === 'null' ? null : (JSON.parse(text) as { exit_code?: number })
}

async function rememberSession(): Promise<void> {
  const found = (await sessions()).find((item) => item.label === sessionLabel)
  if (found === undefined) throw new Error('隔离 server 里没有测试会话 ' + sessionLabel)
  sessionId = found.session_id
  seenSessions.add(sessionId)
}

/** 还活着的桥接进程数：命令行里带本测试会话 id 的 rex do。 */
async function bridgeCount(): Promise<number> {
  if (sessionId === '') return 0
  const { stdout } = await execFileAsync('ps', ['-axo', 'command='])
  return stdout.split('\n').filter((line) => line.includes('ZN_REX_BRIDGE_CONFIG') && line.includes('-s ' + sessionId + ' ')).length
}

/** 系统里读 DSH 命名管道的 cat；用例是串行的，它们只可能属于本测试刚建的句柄。 */
async function catCount(): Promise<number> {
  const { stdout } = await execFileAsync('ps', ['-axo', 'command='])
  return stdout.split('\n').filter((line) => line.startsWith('cat ') && line.includes('/zn-rex-') && line.endsWith('/bridge.fifo')).length
}

/** SIGKILL 本测试会话的全部桥接进程，模拟桥接崩溃。 */
async function killBridges(): Promise<void> {
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,command='])
  for (const line of stdout.split('\n')) {
    if (!line.includes('ZN_REX_BRIDGE_CONFIG') || !line.includes('-s ' + sessionId + ' ')) continue
    const pid = Number(line.trim().split(/\s+/)[0])
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
  }
}

function makeBackend(): RexTerminalBackend {
  const backend = new RexTerminalBackend({
    executable,
    env: serverEnv,
    diagnostic: (message) => {
      diagnostics.push(message)
    },
  })
  backends.push(backend)
  return backend
}

function mirrorOf(handle: TerminalHandle): XtermMirror {
  const mirror = new XtermMirror(handle)
  mirrors.push(mirror)
  return mirror
}

/** 桥接自己确认关掉了页签（true = 宿主不需要按标签兜底关块）。 */
function closedByBridge(handle: RexBridgeHandle): boolean {
  return (handle as unknown as { closedBySelf: boolean }).closedBySelf
}

function rexHandle(handle: TerminalHandle): RexBridgeHandle {
  if (!(handle instanceof RexBridgeHandle)) throw new Error('rex 后端返回的不是 RexBridgeHandle')
  return handle
}

function testSpec(id: string, displayName: string, env: Record<string, string>) {
  return { id, displayName, argv: buildAgentShellLaunch(shell, LAUNCH_LINE).argv, cwd: workDir, cols: 80, rows: 24, env, reuse: true }
}

function withoutRexEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('REX_')) clean[key] = value
  }
  return clean
}

describe.skipIf(!live)('真实 rex 集成（ZN_REX_LIVE=1 才运行；隔离 server）', () => {
  beforeAll(async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string): MediaQueryList => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        // xterm 6 的 CoreBrowserService 还在用已废弃的 addListener / removeListener。
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      })),
    })
    // /tmp 而不是 tmpdir()：Unix socket 路径长度有限。
    workDir = await mkdtemp('/tmp/zn-rex-live-')
    sessionLabel = basename(workDir)
    sock = 'unix:///tmp/zn-rex-live-' + String(process.pid) + '.sock'
    serverEnv = { ...process.env, REX_SERVER: sock }
    server = spawn(executable, ['server', 'run', '--listen', sock], { stdio: 'ignore', env: withoutRexEnv(process.env) })
    const deadline = Date.now() + 15_000
    for (;;) {
      try {
        await rex(['ls', '--json'])
        break
      } catch (error) {
        if (Date.now() >= deadline) throw error
        await sleep(120)
      }
    }
  }, 30_000)

  afterEach(async () => {
    for (const mirror of mirrors) mirror.dispose()
    mirrors = []
    for (const backend of backends) await backend.dispose().catch(() => {})
    backends = []
    diagnostics.length = 0
    if (sessionId !== '') await waitFor(() => bridgeCount().then((count) => count === 0), '桥接进程退出', 8000)
    await rex(['session', 'kill', sessionLabel]).catch(() => {})
    await waitFor(async () => (await sessions()).length === 0, '隔离 server 里的测试会话清理', 8000)
  }, 30_000)

  afterAll(async () => {
    for (const item of await sessions().catch(() => [])) {
      await rex(['session', 'kill', item.session_id]).catch(() => {})
    }
    if (server !== null) {
      const child = server
      server = null
      child.kill('SIGTERM')
      await within(new Promise<void>((done) => {
        child.once('close', () => done())
      }), 8000, '隔离 server 退出').catch(() => {
        child.kill('SIGKILL')
      })
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
    // 不留任何残留：隔离 server、桥接、cat 管道读取器、测试目录都要走干净。
    // 本进程和它的祖先进程不算：启动测试的 shell 命令行里往往也带着 zn-rex-live 之类的字样。
    const family = new Set<number>()
    for (let pid = process.pid; pid > 0 && !family.has(pid);) {
      family.add(pid)
      const { stdout: parent } = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(pid)])
      const next = Number.parseInt(parent.trim(), 10)
      pid = Number.isInteger(next) ? next : 0
    }
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,command='])
    const stray = stdout.split('\n').filter((line) => {
      const pid = Number.parseInt(line.trim(), 10)
      if (Number.isInteger(pid) && family.has(pid)) return false
      return line.includes('zn-rex-live') || line.includes('bridge.fifo') ||
        [...seenSessions].some((id) => line.includes(id))
    })
    expect(stray).toEqual([])
  }, 30_000)

  it('启动、环境变量、输入、resize、detach 保留块、重连带历史、退出码与回收', async () => {
    const backend = makeBackend()
    const spec = testSpec('live-terminal', 'Live rex', { ZN_TEST: 'hello world' })
    const opened = await backend.open({ ...spec, incremental: true })
    const handle = rexHandle(opened.handle)
    await rememberSession()
    expect(opened.detail).toContain('rex · session ' + sessionLabel + ' · block ')
    expect(opened.detail).toContain('新建会话')

    const first = mirrorOf(handle)
    // 块按调用方给的 cwd 启动（/tmp 不解析成 /private/tmp），$PWD 就是 workDir。
    await waitFor(() => first.text().includes('REX_OK:hello_world:' + workDir), '首屏出现 REX_OK', 20_000, first)
    expect(first.patches()[0]?.startsWith('\u001bc')).toBe(true)

    await handle.write("printf 'INPUT_%s\\n' OK\r")
    await waitFor(() => first.text().includes('INPUT_OK'), '输入后的命令输出', 10_000, first)
    await first.settle()
    // 首帧整屏重放，之后全是增量。zsh 起行编辑、执行命令都会翻一次括号粘贴：
    // 模式差异也走增量（只在行补丁前面多发几条模式序列），不该触发整屏重放。
    expect(first.patches().length).toBeGreaterThan(1)
    expect(first.patches().slice(1).filter(isFullReplay)).toEqual([])

    await handle.resize(120, 40)
    await handle.write('stty size\r')
    await waitFor(() => first.text().includes('40 120'), 'stty size 反映 120x40', 10_000, first)
    expect(first.terminal.cols).toBe(120)
    expect(first.terminal.rows).toBe(40)
    // 几何必须先于按新几何生成的补丁到达，否则补丁会落在旧尺寸的屏幕上。
    const geometryAt = first.events.findIndex((event) => event.kind === 'geometry' && event.cols === 120 && event.rows === 40)
    const patchAt = first.events.findIndex((event) => event.kind === 'patch' && event.data.includes('40 120'))
    expect(geometryAt).toBeGreaterThanOrEqual(0)
    expect(geometryAt).toBeLessThan(patchAt)

    // 空闲（内容不变）时不出帧。
    await sleep(700)
    const idle = first.patches().length
    await sleep(1500)
    expect(first.patches().length).toBe(idle)

    // reload / 插件卸载：只断开镜像，块和 Agent 都保留。
    const blockId = handle.id
    expect(blockId).not.toBe('')
    expect((await dshBlocks()).map((item) => item.block_id)).toEqual([blockId])
    await handle.detach()
    await waitFor(() => bridgeCount().then((count) => count === 0), 'detach 后桥接退出', 8000)
    expect((await dshBlocks()).map((item) => item.block_id)).toEqual([blockId])

    const again = rexHandle((await backend.open({ ...spec, reuse: true, incremental: true })).handle)
    expect(await again.ready).toEqual({ blockId, created: false, cols: 120, rows: 40 })
    const second = mirrorOf(again)
    await waitFor(
      () => second.text().includes('REX_OK:hello_world') && second.text().includes('INPUT_OK'),
      '重连首帧带回历史',
      10_000,
      second,
    )

    await again.write('exit 7\r')
    expect(await within(again.done, 10_000, 'Agent 退出事件')).toEqual({ exitCode: 7 })
    await second.settle()
    expect(again.running).toBe(false)
    // Agent 退出：桥接把最终画面和退出码带回 DSH 后自己退出，并顺手关掉 Rex 里的页签。
    await waitFor(() => bridgeCount().then((count) => count === 0), '退出后桥接自行退出', 8000)
    expect(await dshBlocks()).toEqual([])
    // 是桥接自己确认关掉的页签（不是宿主按标签兜底）：closedBySelf 已置位。
    await again.release()
    expect(closedByBridge(again)).toBe(true)
    expect(await dshBlocks()).toEqual([])
  }, 90_000)

  it('外部改动块尺寸（模拟 Rex 窗口拖动 / 分屏）：镜像跟随实际尺寸，DSH 再 resize 时重新接管', async () => {
    const backend = makeBackend()
    const spec = testSpec('live-remote-size', 'Remote size', {})
    const handle = rexHandle((await backend.open({ ...spec, incremental: true })).handle)
    await rememberSession()
    const mirror = mirrorOf(handle)
    await waitFor(() => mirror.text().includes('REX_OK:'), '首屏出现 REX_OK', 20_000, mirror)
    expect([mirror.terminal.cols, mirror.terminal.rows]).toEqual([80, 24])

    // 另一个 client 接管块的尺寸所有权并改成 110x33、保持连接 3 秒 —— 与 Rex GUI 里拖动 / 分屏的效果相同。
    const lua =
      'local s, b = ' + JSON.stringify(sessionId) + ', ' + JSON.stringify(handle.id) + '\n' +
      'rex.session.attach({ session_id = s })\n' +
      'rex.session.own_block({ session_id = s, block_ids = { b }, mode = "take" })\n' +
      'rex.block.call("com.superlogical.terminal", "resize", ' +
      '{ session_id = s, block_id = b, columns = 110, rows = 33 })\n' +
      'rex.sleep(3)\n'
    const remote = rex(['do', '-s', sessionId, '-e', lua])
    await waitFor(
      () => mirror.events.some((event) => event.kind === 'geometry' && event.cols === 110 && event.rows === 33),
      '外部 resize 后收到 geometry 110x33',
      10_000,
      mirror,
    )
    expect([mirror.terminal.cols, mirror.terminal.rows]).toEqual([110, 33])
    await mirror.settle()
    await handle.write('stty size\r')
    await waitFor(() => mirror.text().includes('33 110'), 'stty size 反映外部改成的 110x33', 5000, mirror)

    // 远端 client 离开后，块回到 DSH client 期望的尺寸；镜像跟着回去，不会停在对方的尺寸上。
    await remote
    await waitFor(() => mirror.terminal.cols === 80 && mirror.terminal.rows === 24, '远端离开后回到 80x24', 10_000)
    await mirror.settle()

    // DSH 这边再调整尺寸：重新接管所有权，照常生效。
    await handle.resize(120, 40)
    await handle.write('stty size\r')
    await waitFor(() => mirror.text().includes('40 120'), 'DSH resize 重新接管后的 stty size', 10_000, mirror)

    await handle.detach()
  }, 60_000)

  it('reload 后外部退出、附着已退出的块并自动关页签、重启替换旧块、外部关块、closeOwned', async () => {
    const backend = makeBackend()
    const spec = testSpec('live-terminal-2', 'External', { ZN_TEST: 'second' })
    const first = rexHandle((await backend.open({ ...spec, incremental: false })).handle)
    await rememberSession()
    const firstMirror = mirrorOf(first)
    await waitFor(() => firstMirror.text().includes('REX_OK:second'), '首屏出现 REX_OK', 20_000, firstMirror)
    const blockId = first.id
    expect(blockId).not.toBe('')

    // reload（只断开镜像）之后，用户在 Rex 里直接退出 Agent：这时没有桥接在看着，页签先留在 Rex 里。
    await first.detach()
    await waitFor(() => bridgeCount().then((count) => count === 0), 'detach 后桥接退出', 8000)
    await rex(['send', '-b', blockId, 'exit 3'])
    await rex(['send-key', '-b', blockId, 'enter'])
    await waitFor(async () => (await lastExitOf(blockId)) !== null, 'Agent 在 Rex 里退出', 10_000)
    expect(await dshBlocks()).toHaveLength(1)

    // 再次打开：附着到已退出的块，立即得到退出码和最终画面（客户端显示「会话已结束」），
    // 随后页签自动关闭——Rex 里不留一个已经结束的窗口。
    const exited = rexHandle((await backend.open({ ...spec, incremental: false })).handle)
    const exitedMirror = mirrorOf(exited)
    expect((await exited.ready).blockId).toBe(blockId)
    expect(await within(exited.done, 10_000, '附着已退出块立即结束')).toEqual({ exitCode: 3 })
    await exitedMirror.settle()
    expect(exitedMirror.text()).toContain('exit 3')
    await waitFor(() => bridgeCount().then((count) => count === 0), '退出后桥接自行退出', 8000)
    await waitFor(async () => (await dshBlocks()).length === 0, '已退出的页签自动关闭', 8000)
    await within(exited.settled, 8000, '附着已退出块的收尾')
    expect(closedByBridge(exited)).toBe(true)

    // 重启（new）：替换旧块，新画面不带旧内容。
    const restarted = rexHandle((await backend.open({ ...spec, reuse: false, incremental: false })).handle)
    const restartedMirror = mirrorOf(restarted)
    await waitFor(() => restartedMirror.text().includes('REX_OK:second'), '重启后的首屏', 20_000, restartedMirror)
    expect(restarted.id).not.toBe(blockId)
    expect(restartedMirror.text()).not.toContain('exit 3')
    expect((await dshBlocks()).map((item) => item.block_id)).toEqual([restarted.id])

    // 用户在 Rex 里关掉块：句柄结束，但没有退出码。
    await rex(['block', 'close', restarted.id])
    expect(await within(restarted.done, 10_000, '外部关块')).toEqual({})
    expect(restarted.running).toBe(false)

    // reload 之后显式关闭：按稳定标签找回并关闭，再关一次返回 false。
    const last = rexHandle((await backend.open({ ...spec, incremental: false })).handle)
    mirrorOf(last)
    expect((await last.ready).blockId).not.toBe('')
    expect(await backend.closeOwned(spec.id)).toBe(true)
    expect(await within(last.done, 10_000, 'closeOwned 后句柄结束')).toEqual({})
    expect(await backend.closeOwned(spec.id)).toBe(false)
    expect(await dshBlocks()).toEqual([])
  }, 90_000)

  it('模式转发：括号粘贴、鼠标、应用光标键、备用屏随 Agent 的设置进出镜像', async () => {
    const backend = makeBackend()
    const spec = testSpec('live-modes', 'Live modes', {})
    const handle = rexHandle((await backend.open({ ...spec, incremental: true })).handle)
    const mirror = mirrorOf(handle)
    await waitFor(() => mirror.text().includes('REX_OK::'), '首屏出现 REX_OK', 20_000, mirror)
    // zsh 行编辑默认开着括号粘贴；不把模式转发给镜像，客户端粘贴多行就会被当成逐行回车。
    // 行编辑是在 REX_OK 之后才起来的（也可能和首帧落在同一帧），所以等它进镜像。
    await waitFor(() => mirror.terminal.modes.bracketedPasteMode, '括号粘贴模式进入镜像', 10_000, mirror)
    await mirror.settle()
    expect(mirror.terminal.modes.mouseTrackingMode).toBe('none')
    expect(mirror.patches().some((patch) => patch.includes('\u001b[?2004h'))).toBe(true)

    // 等待串不能出现在键入的命令行里，所以用 printf 的占位符拼出来。
    // zsh 的行编辑在每个提示符出现时都会把括号粘贴重新打开，所以用 sleep 把「提示符还没回来」的窗口留住。
    await handle.write("printf '%b' '\\033[?2004l\\033[?1000h\\033[?1006h\\033[?1h'; printf 'ON_%s\\n' A; sleep 2\r")
    await waitFor(
      () => mirror.text().includes('ON_A') && mirror.terminal.modes.mouseTrackingMode === 'vt200' && !mirror.terminal.modes.bracketedPasteMode,
      '新模式进入镜像',
      10_000,
      mirror,
    )
    expect(mirror.terminal.modes.applicationCursorKeysMode).toBe(true)
    // 模式变化走增量：先退出旧帧独有的模式，再进入新模式，接在行补丁前面；不带终端复位。
    await mirror.settle()
    // 模式序列和 ON_A 是同一条 printf 写出来的，正常落在同一帧；保守起见也看它前一帧。
    const at = mirror.patches().findIndex((patch) => patch.includes('ON_A'))
    expect(at).toBeGreaterThan(0)
    const switched = mirror.patches().slice(at - 1, at + 1)
    expect(switched.every((patch) => !isFullReplay(patch))).toBe(true)
    expect(switched.some((patch) => /^\u001b\[\?2004l(?:\u001b\[\?[0-9]+h)+\u001b\[0m\u001b\[r/.test(patch))).toBe(true)
    // 到这里为止，首帧之后没有发生过整屏重放。
    expect(mirror.patches().slice(1).filter(isFullReplay)).toEqual([])

    // sleep 结束、提示符回来后，行编辑重新打开括号粘贴，镜像跟着回来。
    await waitFor(() => mirror.terminal.modes.bracketedPasteMode, '提示符回来后括号粘贴重新打开', 10_000, mirror)
    expect(mirror.terminal.modes.mouseTrackingMode).toBe('vt200')

    await handle.write("printf '%b' '\\033[?1049h'; printf 'ALT_%s\\n' ON\r")
    await waitFor(
      () => mirror.text().includes('ALT_ON') && mirror.terminal.buffer.active.type === 'alternate',
      '进入备用屏',
      10_000,
      mirror,
    )
    await handle.write("printf '%b' '\\033[?1049l'; printf 'ALT_%s\\n' OFF\r")
    await waitFor(
      () => mirror.text().includes('ALT_OFF') && mirror.terminal.buffer.active.type === 'normal',
      '离开备用屏',
      10_000,
      mirror,
    )
    // 进入备用屏之前的历史还在。
    expect(mirror.text()).toContain('ON_A')

    await handle.write("printf '%b' '\\033[?1000l\\033[?1006l\\033[?1l'; printf 'RESTORE_%s\\n' OK\r")
    await waitFor(
      () => mirror.text().includes('RESTORE_OK') && mirror.terminal.modes.mouseTrackingMode === 'none',
      '模式恢复',
      10_000,
      mirror,
    )
    await mirror.settle()
    expect(mirror.terminal.modes.applicationCursorKeysMode).toBe(false)
    expect(mirror.terminal.modes.bracketedPasteMode).toBe(true)
    await handle.terminate()
    await waitFor(async () => (await dshBlocks()).length === 0, 'terminate 关闭块', 8000)
  }, 90_000)

  it('桥接被异常杀死后重连、不留第二只 cat；从未输入就销毁也不留进程', async () => {
    const backend = makeBackend()
    const spec = testSpec('live-terminal-robust', 'Robust', { ZN_TEST: 'robust' })
    const handle = rexHandle((await backend.open({ ...spec, incremental: true })).handle)
    await rememberSession()
    const mirror = mirrorOf(handle)
    await waitFor(() => mirror.text().includes('REX_OK:robust'), '首屏出现 REX_OK', 20_000, mirror)
    expect(await catCount()).toBe(1)

    // 桥接进程被外部 SIGKILL：宿主按退避重连，历史还在，输入照常。
    diagnostics.length = 0
    await killBridges()
    await waitFor(
      async () => (await bridgeCount()) === 1 && diagnostics.some((item) => item.includes('重连')),
      '桥接崩溃后重连',
      10_000,
      mirror,
    )
    await mirror.settle()
    expect(mirror.text()).toContain('REX_OK:robust')
    await handle.write("printf 'AFTER_%s\\n' RESTART\r")
    await waitFor(() => mirror.text().includes('AFTER_RESTART'), '重连后的输入', 10_000, mirror)
    // 老桥接的 cat 读到 EOF 退出：同一根管道始终只有一只 cat。
    expect(await catCount()).toBe(1)
    await handle.detach()
    await waitFor(async () => (await bridgeCount()) === 0 && (await catCount()) === 0, 'detach 后桥接与 cat 都退出', 8000)

    // 从未输入就销毁：写端可能还没接通，桥接的 cat 也不能留下。
    const idle = rexHandle((await backend.open({ ...spec, reuse: true, incremental: true })).handle)
    await idle.ready
    await idle.detach()
    await waitFor(async () => (await bridgeCount()) === 0 && (await catCount()) === 0, '从未输入就 detach 后不留进程', 8000)
    expect(await backend.closeOwned(spec.id)).toBe(true)
  }, 90_000)

  it('经 CliTerminalController：后端状态、SSE 快照、geometry 帧、reload 只 detach、reload 后 closeOwned', async () => {
    const backend = makeBackend()
    const spawnTerminal = vi.fn()
    const subprocess = {
      spawnTerminal,
      terminalEnvironment: async () => ({ defaultShell: shell }),
      resolveExecutable: async (candidate: string) => candidate,
    }
    const controller = new CliTerminalController(subprocess as never, () => workDir, [backend], (message) => {
      diagnostics.push(message)
    })
    const id = 'live-terminal:ctrl'
    const managed = await controller.openTerminal({
      id,
      agentId: 'ctrl',
      displayName: 'Ctrl',
      command: LAUNCH_LINE,
      cwd: workDir,
      cols: 100,
      rows: 30,
    })
    await rememberSession()
    expect(managed.status.backend).toBe('rex')
    expect(managed.status.backendNote).toContain('rex · session ' + sessionLabel)
    expect(managed.status.cols).toBe(100)
    expect(managed.status.rows).toBe(30)
    expect(spawnTerminal).not.toHaveBeenCalled()

    const frames: SseFrame[] = []
    const res = {
      write: (chunk: string) => {
        frames.push(JSON.parse(chunk.slice(6)) as SseFrame)
      },
      once: () => {},
      off: () => {},
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
    }
    await managed.attachSse(res as never)
    const streamText = (): string => frames.map((frame) => (frame.screen ?? '') + (frame.data ?? '')).join('')
    await waitFor(() => streamText().includes('REX_OK:'), 'SSE 快照/输出帧含 REX_OK', 20_000)
    await managed.write("printf 'CTRL_%s\\n' OK\r")
    await waitFor(() => streamText().includes('CTRL_OK'), '经控制器输入后的输出', 10_000)

    // rex 的尺寸以块的实际尺寸为准：请求 resize 后由 geometry 帧把实际几何带回来。
    await managed.resize(120, 40)
    await managed.write('stty size\r')
    await waitFor(
      () => frames.some((frame) => frame.type === 'geometry' && frame.cols === 120 && frame.rows === 40),
      'geometry 帧',
      10_000,
    )
    expect(managed.status.cols).toBe(120)
    expect(managed.status.rows).toBe(40)
    await waitFor(() => streamText().includes('40 120'), 'stty size 反映 120x40', 10_000)

    // reload：控制器销毁只断开镜像，块与 Agent 保留。
    await controller.dispose()
    expect(await dshBlocks()).toHaveLength(1)
    // reload 之后显式关闭：新控制器按稳定标签找回并关闭。
    const reloaded = new CliTerminalController(subprocess as never, () => workDir, makeBackend())
    expect(await reloaded.close(id)).toBe(true)
    await waitFor(async () => (await dshBlocks()).length === 0, 'closeOwned 回收块', 8000)
  }, 90_000)
})
