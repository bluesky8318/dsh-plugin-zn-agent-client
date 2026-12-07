/**
 * herdr 终端后端：复用本机 herdr CLI 的持久 pane 与控制流。
 *
 * herdr 0.9.x 的 terminal session control stdout 是 NDJSON：
 *   {"type":"terminal.frame","encoding":"ansi","bytes":"<base64>",...}
 * 这里只负责 NDJSON/base64 ↔ ANSI 字节、输入/resize 命令与 pane 生命周期；
 * 上层仍消费 TerminalHandle，因此 xterm、SSE、screen buffer 完全复用。
 *
 * @module dsh-plugin-zn-agent-client/acp/herdr-terminal
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type {
  TerminalBackend,
  TerminalBackendLaunch,
  TerminalBackendOpen,
  TerminalHandle,
} from './cli-terminal.ts'

const LABEL_PREFIX = 'DSH · '
const DEFAULT_SESSION = ''
const COMMAND_TIMEOUT_MS = 10_000
const CONTROL_READY_TIMEOUT_MS = 6_000

export interface HerdrTerminalBackendOptions {
  /** herdr 可执行文件；缺省从 PATH 查找。 */
  executable?: string
  /** 缺省/空串复用 herdr default 会话；命名会话仅用于隔离测试或高级调试。 */
  session?: string
  /** 进程环境（集成探针可隔离 XDG_CONFIG_HOME）。 */
  env?: NodeJS.ProcessEnv
  /** 经宿主登录 shell 解析 bare command，避免 GUI PATH 缺少 Homebrew。 */
  resolveExecutable?: (candidate: string) => Promise<string>
  startupTimeoutMs?: number
  diagnostic?: (message: string) => void
}

interface CommandResult {
  stdout: string
  stderr: string
}

interface PaneTarget {
  workspaceId: string
  workspaceLabel: string
  tabId: string
  paneId: string
}

interface WorkspaceTarget {
  workspaceId: string
  label: string
}

/** 将 /tmp 与 /private/tmp 等等价路径归一，作为 DSH ↔ herdr 工作区身份。 */
export async function canonicalHerdrPath(value: string): Promise<string> {
  const absolute = resolve(value)
  try {
    return await realpath(absolute)
  } catch {
    return absolute
  }
}

/** 标签既可读又能精确找回自己的 tab；短哈希避免同名 Agent/会话互相接管。 */
export function herdrTerminalTabSuffix(terminalId: string): string {
  return createHash('sha256').update(terminalId).digest('hex').slice(0, 10)
}

export function herdrTerminalTabLabel(terminalId: string, displayName: string): string {
  const name = displayName.trim().replace(/\s+/g, ' ').slice(0, 48) || 'Agent'
  return LABEL_PREFIX + name + ' · ' + herdrTerminalTabSuffix(terminalId)
}

/** close 在 reload 后不知道旧 displayName，仍可按完整前缀 + 稳定 id 后缀精确识别。 */
export function isHerdrTerminalTabOwnedBy(terminalId: string, label: string): boolean {
  return label.startsWith(LABEL_PREFIX) && label.endsWith(' · ' + herdrTerminalTabSuffix(terminalId))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function trimDiagnostic(text: string): string {
  return text.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 600)
}

/** POSIX shell 单引号引用：argv 的每个元素必须仍是一个独立参数。 */
export function quotePosixArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

/** 用 exec 替换临时登录 shell；多语句 handoff 仍完整作为 zsh -c 的一个参数。 */
export function buildHerdrExecInput(argv: readonly string[]): string {
  if (argv.length === 0) throw new Error('herdr 启动 argv 不能为空')
  return 'exec ' + argv.map(quotePosixArgument).join(' ') + '\r'
}

export type HerdrControlEvent =
  | { kind: 'frame'; data: Uint8Array }
  | { kind: 'closed'; reason: string }
  | { kind: 'other' }

/** 解析一行控制流；非法 JSON / 不支持的帧编码要显式失败，不能静默丢屏。 */
export function parseHerdrControlLine(line: string): HerdrControlEvent {
  const value: unknown = JSON.parse(line)
  if (typeof value !== 'object' || value === null) return { kind: 'other' }
  const record = value as Record<string, unknown>
  if (record.type === 'terminal.closed') {
    return { kind: 'closed', reason: typeof record.reason === 'string' ? record.reason : '' }
  }
  if (record.type !== 'terminal.frame') return { kind: 'other' }
  if (record.encoding !== 'ansi' || typeof record.bytes !== 'string') {
    throw new Error('herdr 控制流包含不支持的 terminal.frame 编码')
  }
  return { kind: 'frame', data: Buffer.from(record.bytes, 'base64') }
}

/** 单个 terminal session control 子进程的 TerminalHandle 适配。 */
export class HerdrControlHandle implements TerminalHandle {
  readonly output: AsyncIterable<Uint8Array>
  readonly done: Promise<void>
  readonly ready: Promise<void>
  running = true

  private readonly chunks: Uint8Array[] = []
  private pendingNext: ((result: IteratorResult<Uint8Array>) => void) | null = null
  private outputEnded = false
  private lineBuffer = ''
  private stderrTail = ''
  private sawFrame = false
  private protocolClosed = false
  private intentional = false
  private readySettled = false
  private doneSettled = false
  private readyResolve!: () => void
  private readyReject!: (error: Error) => void
  private doneResolve!: () => void
  private doneReject!: (error: Error) => void

  constructor(
    private readonly child: ChildProcess,
    private readonly closePane: () => Promise<void>,
    private readonly onFinal: () => void,
  ) {
    this.output = {
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: (): Promise<IteratorResult<Uint8Array>> => this.next(),
      }),
    }
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    this.done = new Promise<void>((resolve, reject) => {
      this.doneResolve = resolve
      this.doneReject = reject
    })
    // open() 在 ready 之后才把 done 交给 ManagedTerminal；先挂兜底避免提前退出造成 unhandled rejection。
    void this.ready.catch(() => {})
    void this.done.catch(() => {})

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { this.acceptStdout(chunk) })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000)
    })
    child.once('error', (error) => { this.fail(error) })
    child.once('close', (code, signal) => {
      if (this.protocolClosed || this.intentional || (code === 0 && this.sawFrame)) {
        this.succeed()
      } else {
        const detail = trimDiagnostic(this.stderrTail)
        this.fail(new Error(
          'herdr 控制流异常退出（code=' + String(code) + ', signal=' + String(signal) + '）'
          + (detail === '' ? '' : '：' + detail),
        ))
      }
      this.onFinal()
    })
  }

  async waitReady(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(new Error('等待 herdr 首帧超时')) }, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async write(data: string): Promise<void> {
    await this.writeCommand({ type: 'terminal.input', bytes: Buffer.from(data, 'utf8').toString('base64') })
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.writeCommand({ type: 'terminal.resize', cols, rows })
  }

  /** 关闭仍然存活的 pane，再结束控制流；close() 超时兜底由 ManagedTerminal 调用。 */
  async terminate(): Promise<void> {
    this.intentional = true
    try {
      await this.closePane()
    } finally {
      this.dispose()
    }
  }

  /** late-open / reload 只 detach 控制流，不能隐式关闭 Agent pane。 */
  detach(): void {
    this.dispose()
  }

  /** 只断开控制流；herdr pane 本身可继续存活。 */
  dispose(): void {
    this.intentional = true
    try {
      this.child.kill('SIGTERM')
    } catch {
      // 已退出。
    }
    this.succeed()
    this.onFinal()
  }

  private next(): Promise<IteratorResult<Uint8Array>> {
    const chunk = this.chunks.shift()
    if (chunk !== undefined) return Promise.resolve({ done: false, value: chunk })
    if (this.outputEnded) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve) => { this.pendingNext = resolve })
  }

  private acceptStdout(chunk: string): void {
    this.lineBuffer += chunk
    for (;;) {
      const newline = this.lineBuffer.indexOf('\n')
      if (newline < 0) break
      const line = this.lineBuffer.slice(0, newline).trim()
      this.lineBuffer = this.lineBuffer.slice(newline + 1)
      if (line === '') continue
      try {
        const event = parseHerdrControlLine(line)
        if (event.kind === 'frame') {
          this.sawFrame = true
          this.chunks.push(event.data)
          this.pendingNext?.({ done: false, value: this.chunks.shift()! })
          this.pendingNext = null
          if (!this.readySettled) {
            this.readySettled = true
            this.readyResolve()
          }
        } else if (event.kind === 'closed') {
          this.protocolClosed = true
          this.succeed()
        }
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
        try { this.child.kill('SIGTERM') } catch { /* 已退出 */ }
        break
      }
    }
  }

  private endOutput(): void {
    this.outputEnded = true
    this.pendingNext?.({ done: true, value: undefined })
    this.pendingNext = null
  }

  private succeed(): void {
    this.running = false
    this.endOutput()
    if (!this.readySettled) {
      this.readySettled = true
      this.readyReject(new Error(trimDiagnostic(this.stderrTail) || 'herdr pane 在首帧前退出'))
    }
    if (!this.doneSettled) {
      this.doneSettled = true
      this.doneResolve()
    }
  }

  private fail(error: Error): void {
    this.running = false
    this.endOutput()
    if (!this.readySettled) {
      this.readySettled = true
      this.readyReject(error)
    }
    if (!this.doneSettled) {
      this.doneSettled = true
      this.doneReject(error)
    }
  }

  private async writeCommand(command: Record<string, unknown>): Promise<void> {
    if (!this.running || this.child.stdin === null || this.child.stdin.destroyed) {
      throw new Error('herdr 控制流不可写')
    }
    const line = JSON.stringify(command) + '\n'
    await new Promise<void>((resolve, reject) => {
      try {
        this.child.stdin!.write(line, 'utf8', (error) => {
          if (error) reject(error)
          else resolve()
        })
      } catch (error) {
        reject(error)
      }
    })
  }
}

export class HerdrTerminalBackend implements TerminalBackend {
  readonly name = 'herdr' as const
  private executable: string
  private readonly session: string
  private readonly env: NodeJS.ProcessEnv
  private readonly resolveExecutable: ((candidate: string) => Promise<string>) | undefined
  private readonly startupTimeoutMs: number
  private readonly diagnostic: (message: string) => void
  private available: Promise<void> | null = null
  private serverReady: Promise<void> | null = null
  private ownedServer: ChildProcess | null = null
  private readonly controls = new Set<HerdrControlHandle>()
  private readonly workspaceLocks = new Map<string, Promise<void>>()
  private disposed = false

  constructor(options: HerdrTerminalBackendOptions = {}) {
    this.executable = options.executable ?? 'herdr'
    this.session = options.session ?? DEFAULT_SESSION
    this.env = options.env ?? process.env
    this.resolveExecutable = options.resolveExecutable
    this.startupTimeoutMs = options.startupTimeoutMs ?? 8_000
    this.diagnostic = options.diagnostic ?? (() => {})
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('herdr 后端已关闭')
  }

  async open(spec: TerminalBackendLaunch): Promise<TerminalBackendOpen> {
    this.assertActive()
    if (process.platform === 'win32') throw new Error('herdr 后端暂不支持 Windows')
    await this.ensureAvailable()
    this.assertActive()
    await this.ensureServer()
    this.assertActive()

    let created = false
    let target: PaneTarget | null = null
    let control: HerdrControlHandle | null = null
    let launched = false
    try {
      const prepared = await this.prepareTarget(spec)
      target = prepared.target
      created = prepared.created
      const paneId = target.paneId
      const child = spawn(this.executable, [
        ...this.baseArgs(),
        'terminal', 'session', 'control', paneId,
        '--cols', String(spec.cols),
        '--rows', String(spec.rows),
        '--takeover',
      ], {
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      control = new HerdrControlHandle(
        child,
        async () => { await this.run(['pane', 'close', paneId]) },
        () => {
          if (control !== null) this.controls.delete(control)
        },
      )
      this.controls.add(control)
      await control.waitReady(CONTROL_READY_TIMEOUT_MS)
      this.assertActive()
      if (created) {
        await control.write(buildHerdrExecInput(spec.argv))
        launched = true
      }
      return {
        handle: control,
        detail: 'herdr ' + (this.session === '' ? 'default' : this.session)
          + ' · workspace ' + target.workspaceLabel + ' · pane ' + paneId,
      }
    } catch (error) {
      control?.dispose()
      // reload 发生在启动命令落盘之后时保留 Agent，交给新控制器按稳定标签重连；
      // 尚未启动 Agent 的新建空壳 pane 则可以安全回收。
      if (created && target !== null && !launched) {
        await this.run(['pane', 'close', target.paneId]).catch(() => {})
      }
      // server 可能在使用期间退出；下次 open 重新检测，而不是永久缓存旧成功状态。
      this.serverReady = null
      throw error
    }
  }

  /** reload 后尚未 attach 也能显式关闭自己的 pane；只扫描，绝不创建 workspace/tab。 */
  async closeOwned(terminalId: string): Promise<boolean> {
    if (this.disposed) return false
    try {
      await this.ensureAvailable()
    } catch (error) {
      this.diagnostic('关闭 herdr 终端前探测失败：' + errorText(error))
      return false
    }
    if (this.disposed || !(await this.serverIsRunning())) return false
    let workspaces: Array<Record<string, unknown>>
    try {
      const result = await this.run(['workspace', 'list'])
      const payload: unknown = JSON.parse(result.stdout)
      workspaces = (payload as { result?: { workspaces?: Array<Record<string, unknown>> } }).result?.workspaces ?? []
    } catch (error) {
      this.diagnostic('枚举 herdr 工作区失败：' + errorText(error))
      return false
    }
    let closed = false
    for (const workspace of workspaces) {
      if (this.disposed) return closed
      const workspaceId = workspace.workspace_id
      if (typeof workspaceId !== 'string') continue
      const tabResult = await this.run(['tab', 'list', '--workspace', workspaceId])
      const tabPayload: unknown = JSON.parse(tabResult.stdout)
      const tabs = (tabPayload as { result?: { tabs?: Array<Record<string, unknown>> } }).result?.tabs ?? []
      const ownedTabIds = new Set(tabs.filter((tab) =>
        typeof tab.tab_id === 'string'
        && typeof tab.label === 'string'
        && isHerdrTerminalTabOwnedBy(terminalId, tab.label)
      ).map((tab) => tab.tab_id as string))
      if (ownedTabIds.size === 0) continue
      const paneResult = await this.run(['pane', 'list', '--workspace', workspaceId])
      const panePayload: unknown = JSON.parse(paneResult.stdout)
      const panes = (panePayload as { result?: { panes?: Array<Record<string, unknown>> } }).result?.panes ?? []
      for (const pane of panes) {
        if (typeof pane.pane_id !== 'string' || typeof pane.tab_id !== 'string' || !ownedTabIds.has(pane.tab_id)) continue
        await this.run(['pane', 'close', pane.pane_id])
        closed = true
      }
    }
    return closed
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const control of [...this.controls]) control.dispose()
    this.controls.clear()
    const owned = this.ownedServer
    this.ownedServer = null
    // default 是用户共享 server：即便由本插件拉起，也不能在插件重载/退出时停掉。
    // 隔离命名会话仍由创建者回收，供测试与高级调试使用。
    if (this.session !== '' && owned !== null && owned.exitCode === null && !owned.killed) {
      await this.run(['server', 'stop']).catch((error: unknown) => {
        this.diagnostic('停止 herdr 服务失败：' + errorText(error))
        try { owned.kill('SIGTERM') } catch { /* 已退出 */ }
      })
    }
  }

  private baseArgs(): string[] {
    return this.session === '' ? [] : ['--session', this.session]
  }

  private run(args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      execFile(this.executable, [...this.baseArgs(), ...args], {
        env: this.env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          const detail = trimDiagnostic(stderr)
          reject(new Error(detail === '' ? error.message : detail))
        } else {
          resolve({ stdout, stderr })
        }
      })
    })
  }

  private ensureAvailable(): Promise<void> {
    if (this.available !== null) return this.available
    this.available = (async () => {
      if (this.resolveExecutable !== undefined && !/[\\/]/.test(this.executable)) {
        try {
          const resolved = await this.resolveExecutable(this.executable)
          if (resolved !== '') this.executable = resolved
        } catch {
          // 继续用原命令探测；失败时统一走 PTY 回落，不影响终端可用性。
        }
      }
      await this.run(['--version'], 2500)
    })().catch((error: unknown) => {
      this.available = null
      throw new Error('未检测到可用的 herdr CLI：' + errorText(error))
    })
    return this.available
  }

  private async serverIsRunning(): Promise<boolean> {
    try {
      const result = await this.run(['status'], 1800)
      return result.stdout.includes('status: running')
    } catch {
      return false
    }
  }

  private ensureServer(): Promise<void> {
    if (this.serverReady !== null) return this.serverReady
    this.serverReady = this.startServer().catch((error: unknown) => {
      this.serverReady = null
      throw error
    })
    return this.serverReady
  }

  private async startServer(): Promise<void> {
    if (await this.serverIsRunning()) return
    this.assertActive()
    let earlyError: Error | null = null
    let stderrTail = ''
    const child = spawn(this.executable, [...this.baseArgs(), 'server'], {
      env: this.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4000) })
    // child.unref 不会自动 unref stdio pipe；支持时一并解引用，避免阻止宿主退出。
    ;(child.stderr as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.()
    child.once('error', (error) => { earlyError = error })
    child.unref()
    const deadline = Date.now() + this.startupTimeoutMs
    while (Date.now() < deadline) {
      if (earlyError !== null) throw earlyError
      if (child.exitCode !== null) {
        const detail = trimDiagnostic(stderrTail)
        throw new Error('herdr server 提前退出（code=' + String(child.exitCode) + '）'
          + (detail === '' ? '' : '：' + detail))
      }
      if (await this.serverIsRunning()) {
        this.ownedServer = child
        this.diagnostic(this.session === ''
          ? '已启动 herdr default server（共享，插件退出时保留）'
          : '已启动 herdr 命名会话：' + this.session)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    // default 可能仍在慢启动；共享 server 只能报错/回落，绝不能由插件终止。
    if (this.session !== '') {
      try { child.kill('SIGTERM') } catch { /* 已退出 */ }
    }
    const detail = trimDiagnostic(stderrTail)
    throw new Error('herdr server 启动超时' + (detail === '' ? '' : '：' + detail))
  }

  /** 同一 cwd 的并发 open 串行解析/创建，避免重复 workspace；不同工作区仍可并行。 */
  private withWorkspaceLock<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.workspaceLocks.get(cwd) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(operation)
    const settled = task.then(() => undefined, () => undefined)
    this.workspaceLocks.set(cwd, settled)
    return task.finally(() => {
      if (this.workspaceLocks.get(cwd) === settled) this.workspaceLocks.delete(cwd)
    })
  }

  private async prepareTarget(spec: TerminalBackendLaunch): Promise<{ target: PaneTarget; created: boolean }> {
    const canonicalCwd = await canonicalHerdrPath(spec.cwd)
    return this.withWorkspaceLock(canonicalCwd, async () => {
      this.assertActive()
      const workspaces = await this.matchingWorkspaces(canonicalCwd)
      this.assertActive()
      const tabLabel = herdrTerminalTabLabel(spec.id, spec.displayName)
      if (spec.reuse) {
        for (const workspace of workspaces) {
          const existing = await this.findTarget(workspace, tabLabel)
          if (existing !== null) return { target: existing, created: false }
        }
      }
      const workspace = workspaces[0]
      const target = workspace !== undefined
        ? await this.createTabTarget(spec, workspace, tabLabel)
        : await this.createWorkspaceTarget(spec, canonicalCwd, tabLabel)
      return { target, created: true }
    })
  }

  /** herdr 0.9.x 的 workspace 不带 cwd；用各 pane 的启动 cwd 还原工作区路径。 */
  private async matchingWorkspaces(canonicalCwd: string): Promise<WorkspaceTarget[]> {
    const result = await this.run(['workspace', 'list'])
    const payload: unknown = JSON.parse(result.stdout)
    const workspaces = (payload as { result?: { workspaces?: Array<Record<string, unknown>> } }).result?.workspaces ?? []
    const matches: WorkspaceTarget[] = []
    for (const workspace of workspaces) {
      const workspaceId = workspace.workspace_id
      if (typeof workspaceId !== 'string') continue
      const paneResult = await this.run(['pane', 'list', '--workspace', workspaceId])
      const panePayload: unknown = JSON.parse(paneResult.stdout)
      const panes = (panePayload as { result?: { panes?: Array<Record<string, unknown>> } }).result?.panes ?? []
      for (const pane of panes) {
        if (typeof pane.cwd !== 'string') continue
        if (await canonicalHerdrPath(pane.cwd) === canonicalCwd) {
          matches.push({
            workspaceId,
            label: typeof workspace.label === 'string' ? workspace.label : workspaceId,
          })
          break
        }
      }
    }
    return matches
  }

  private addEnvironment(args: string[], env: Record<string, string>): void {
    for (const [key, value] of Object.entries(env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) args.push('--env', key + '=' + value)
    }
  }

  private rootPaneOf(stdout: string, command: string): Record<string, unknown> {
    const payload: unknown = JSON.parse(stdout)
    const root = (payload as { result?: { root_pane?: Record<string, unknown> } }).result?.root_pane
    if (typeof root?.pane_id !== 'string' || typeof root.workspace_id !== 'string' || typeof root.tab_id !== 'string') {
      throw new Error('herdr ' + command + ' 未返回 root_pane.pane_id/workspace_id/tab_id')
    }
    return root
  }

  /**
   * 路径没有对应 workspace：先保留普通 shell root，再为 Agent 新建独立 tab。
   * herdr 会删除最后一个 pane 退出后的空 workspace；不能把唯一 root 直接 exec 成 Agent。
   * Agent 的环境变量也只注入自己的 tab，不污染用于保留 workspace 的 shell。
   */
  private async createWorkspaceTarget(
    spec: TerminalBackendLaunch,
    canonicalCwd: string,
    tabLabel: string,
  ): Promise<PaneTarget> {
    const workspaceLabel = basename(canonicalCwd) || canonicalCwd
    const result = await this.run([
      'workspace', 'create',
      '--cwd', spec.cwd,
      '--label', workspaceLabel,
      '--no-focus',
    ])
    const payload: unknown = JSON.parse(result.stdout)
    const workspace = (payload as { result?: { workspace?: Record<string, unknown> } }).result?.workspace
    const root = this.rootPaneOf(result.stdout, 'workspace create')
    return this.createTabTarget(spec, {
      workspaceId: root.workspace_id as string,
      label: typeof workspace?.label === 'string' ? workspace.label : workspaceLabel,
    }, tabLabel)
  }

  /** 已有 workspace：只新建自己的 tab，绝不 exec/接管其中已有的 pane。 */
  private async createTabTarget(
    spec: TerminalBackendLaunch,
    workspace: WorkspaceTarget,
    tabLabel: string,
  ): Promise<PaneTarget> {
    const args = [
      'tab', 'create',
      '--workspace', workspace.workspaceId,
      '--cwd', spec.cwd,
      '--label', tabLabel,
      '--no-focus',
    ]
    this.addEnvironment(args, spec.env)
    const result = await this.run(args)
    const root = this.rootPaneOf(result.stdout, 'tab create')
    return {
      workspaceId: root.workspace_id as string,
      workspaceLabel: workspace.label,
      tabId: root.tab_id as string,
      paneId: root.pane_id as string,
    }
  }

  /** attach 只按 DSH 终端标签找回自己的 tab/pane；同工作区其他 pane 不匹配。 */
  private async findTarget(workspace: WorkspaceTarget, tabLabel: string): Promise<PaneTarget | null> {
    const tabResult = await this.run(['tab', 'list', '--workspace', workspace.workspaceId])
    const tabPayload: unknown = JSON.parse(tabResult.stdout)
    const tabs = (tabPayload as { result?: { tabs?: Array<Record<string, unknown>> } }).result?.tabs ?? []
    const tab = tabs.find((candidate) => candidate.label === tabLabel && typeof candidate.tab_id === 'string')
    if (tab === undefined) return null
    const tabId = tab.tab_id as string
    const paneResult = await this.run(['pane', 'list', '--workspace', workspace.workspaceId])
    const panePayload: unknown = JSON.parse(paneResult.stdout)
    const panes = (panePayload as { result?: { panes?: Array<Record<string, unknown>> } }).result?.panes ?? []
    const pane = panes.find((candidate) => candidate.tab_id === tabId && typeof candidate.pane_id === 'string')
    if (pane === undefined) return null
    return { workspaceId: workspace.workspaceId, workspaceLabel: workspace.label, tabId, paneId: pane.pane_id as string }
  }
}
