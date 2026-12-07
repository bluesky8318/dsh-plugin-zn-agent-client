/**
 * CLI Agent 终端的浏览器半边（dsh-agents-cli 同款传输层）。
 *
 * 与宿主 `src/acp/cli-routes.ts` 的 SSE 协议配对：
 *   POST /open    幂等打开/复用 PTY（服务端负责「只敲一次启动命令」）
 *   POST /stream  SSE：snapshot（屏幕回放）+ output（增量）+ state（可写/状态）
 *   POST /input   键击 write / 尺寸 resize
 *
 * 会话按 agentId 全局复用：进程与屏幕状态活在本模块注册表里，React 视图
 * 挂载/卸载/切换芯片只是 attach/detach DOM，不杀进程（终端停在隐蔽节点）。
 * @module dsh-plugin-zn-agent-client/client/agent-stream
 */

import { FitAddon, type ITerminalDimensions } from '@xterm/addon-fit'
import { Terminal, type IDisposable } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'
import { WebUrlLinkProvider, openWebUrl } from './term-links.ts'

/** 与宿主 cli-routes.ts 一致的路由与防误触头。 */
const OPEN_URL = '/api/zn-agent-client/open'
const STREAM_URL = '/api/zn-agent-client/stream'
const INPUT_URL = '/api/zn-agent-client/input'
const STATE_URL = '/api/zn-agent-client/state'
const SESSIONS_URL = '/api/zn-agent-client/sessions'
/** 插件路由防误触头（视图内其他 fetch 也复用）。 */
export const GUARD = { 'x-zn-agent-client': '1', 'content-type': 'application/json' } as const

/** 终端发给视图的一次性提示（复制/粘贴/打开链接的结果），视图把它变成 toast。 */
export type TermNotice = 'copied' | 'copyFailed' | 'pasteFailed' | 'linkBlocked' | 'linkOpenFailed'

/** 一次被智能选择接管的按下（等松手时判断是「拖选」还是「点击」）。 */
interface PendingClick {
  x: number
  y: number
  target: Element
  source: MouseEvent
  moved: boolean
  /** 按下时指针是否落在链接上（是则松手时不再补发点击，否则链接会被激活两次）。 */
  onLink: boolean
}

/**
 * 克隆一个鼠标事件。xterm 不看 isTrusted，合成事件与真实事件同等处理，
 * 所以可以「改掉修饰键再重放」来骗过内核的强制选择判定。
 * @param type 事件类型。
 * @param source 原事件。
 * @param overrides 要改写的字段。
 * @returns 新的事件对象。
 */
function cloneMouseEvent(type: string, source: MouseEvent, overrides: Partial<MouseEventInit>): MouseEvent {
  return new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: source.view,
    detail: source.detail,
    button: source.button,
    buttons: source.buttons,
    clientX: source.clientX,
    clientY: source.clientY,
    screenX: source.screenX,
    screenY: source.screenY,
    ctrlKey: source.ctrlKey,
    metaKey: source.metaKey,
    altKey: source.altKey,
    shiftKey: source.shiftKey,
    ...overrides,
  })
}

/**
 * 写系统剪贴板：优先异步 API，被拒时退回 execCommand（webview 里更稳）。
 * @param text 要写入的文字。
 * @returns 是否写入成功。
 */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 继续走 execCommand 兜底
  }
  try {
    const holder = document.createElement('textarea')
    holder.value = text
    holder.setAttribute('aria-hidden', 'true')
    holder.style.cssText = 'position:fixed;left:-9999em;top:0;width:0;height:0;opacity:0'
    document.body.appendChild(holder)
    holder.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(holder)
    return ok
  } catch {
    return false
  }
}

/** 历史会话条目（宿主 cli-sessions.ts 的 CliSessionEntry 同构）。 */
export interface CliSessionEntry {
  readonly id: string
  readonly summary: string
  readonly updatedAt: string
  readonly source: 'cli' | 'index'
  /** 会话自己的工作目录（jsonl 头记录）；resume 时原样传给 /open 纠正 spawn cwd。 */
  readonly cwd?: string
}

/** 会话动作（新会话/继续最近/还原指定会话；new 可带 Handoff 交接首条 prompt）。 */
export type SessionAction =
  | { readonly mode: 'new'; readonly initialPrompt?: string }
  | { readonly mode: 'continue' }
  | { readonly mode: 'resume'; readonly resumeTarget: string; readonly cwd?: string }

/** 服务端环境上限（snapshot 帧里的 environment 同构）。 */
interface TermEnvironment {
  cwd: string
  maxCols: number
  maxRows: number
  scrollback: number
  maxInputBytes: number
  maxBufferedBytes: number
}

/** 服务端状态快照（TerminalStatus 的 JSON 形态）。 */
interface TermInfo {
  id: string
  agentId: string
  displayName: string
  command: string
  launch: string
  cwd: string
  cols: number
  rows: number
  state: 'running' | 'exited'
  exitCode: number | null
  error: string
  backend: 'pty' | 'herdr' | 'rex'
  backendNote: string
}

/** SSE 帧的联合。 */
export type StreamFrame =
  | { type: 'snapshot'; sequence: number; screen: string; info: TermInfo; writable: boolean; environment: TermEnvironment }
  | { type: 'output'; sequence: number; data: string }
  /** 外部终端管理器（rex）那边块的实际尺寸变了：宿主镜像已按它对齐，本地要跟着走。 */
  | { type: 'geometry'; sequence: number; cols: number; rows: number }
  | { type: 'state'; info: TermInfo; writable: boolean }

/**
 * geometry 帧 → 本地终端应采用的尺寸；不是 geometry 帧或尺寸非法时返回 null（保持现状）。
 * 导出只为单测：这段决策不依赖 DOM。
 */
export function geometryTarget(frame: StreamFrame, current: { cols: number; rows: number }): { cols: number; rows: number } | null {
  if (frame.type !== 'geometry') return null
  const cols = clampDimension(frame.cols, LOCAL_LIMITS.maxCols, current.cols)
  const rows = clampDimension(frame.rows, LOCAL_LIMITS.maxRows, current.rows)
  return cols === current.cols && rows === current.rows ? null : { cols, rows }
}

/** React 订阅用的外部状态。 */
export interface SessionState {
  /** connecting：还没拿到快照；live：快照已到；reconnecting：传输断了在重连；exited：进程结束。 */
  readonly phase: 'connecting' | 'live' | 'reconnecting' | 'exited'
  readonly writable: boolean
  readonly info: TermInfo | undefined
  /** 最近一次错误文案（重连中/退出时展示）。 */
  readonly error: string
}

const INITIAL_STATE: SessionState = { phase: 'connecting', writable: false, info: undefined, error: '' }

/** 与宿主 LIMITS 对齐的本地钳制（快照到达前就要建终端）。 */
const LOCAL_LIMITS = { maxCols: 500, maxRows: 200, scrollback: 2000 }

function clampDimension(value: number, max: number, fallback: number): number {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback
}

/** 等宽字体栈：跟宿主终端一致，不跟随容器正文/系统字体。 */
const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

/** SSE 文本缓冲解析：按空行分帧，取 `data:` 行的 JSON。 */
function readFrames(buffer: string): { frames: StreamFrame[]; rest: string } {
  const frames: StreamFrame[] = []
  let rest = buffer
  for (;;) {
    const boundary = rest.indexOf('\n\n')
    if (boundary < 0) break
    const raw = rest.slice(0, boundary)
    rest = rest.slice(boundary + 2)
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue
      try {
        frames.push(JSON.parse(line.slice(5).trim()) as StreamFrame)
      } catch {
        // 半帧/脏帧直接丢弃——下一帧快照或 state 会纠正状态。
      }
    }
  }
  return { frames, rest }
}

/** 视图不可见时的 DOM 停车场：终端 detach 到这里，进程不死。 */
const parkingNode: HTMLElement | null = typeof document === 'undefined'
  ? null
  : (() => {
    const node = document.createElement('div')
    node.setAttribute('aria-hidden', 'true')
    node.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none'
    document.body.appendChild(node)
    return node
  })()

/**
 * 一个 agent 一个会话：xterm 实例 + 传输 + 拟合 + 主题都归它管。
 * React 只是外壳——挂 DOM、订阅状态。
 */
export class AgentTerminalSession {
  readonly agentId: string
  /** PTY 复合键 `DSH会话id:agentId`（方案A 每会话一实例）；宿主路由用它找终端。 */
  readonly terminalId: string
  private readonly listeners = new Set<() => void>()
  private snapshotState: SessionState = INITIAL_STATE
  sessionKey: string
  private terminal: Terminal | undefined
  private fit: FitAddon | undefined
  private webgl: WebglAddon | undefined
  private container: HTMLElement | null = null
  private host: HTMLElement | null = null
  private element: HTMLElement = null as unknown as HTMLElement
  private streamLive = false
  private controller: AbortController | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private writable = false
  private sendTimer: ReturnType<typeof setTimeout> | undefined
  private sendBuffer = ''
  private fitScheduled = false
  private observer: ResizeObserver | undefined
  private lastDimensions: ITerminalDimensions | undefined
  /** 智能选择：鼠标追踪型 TUI 里把拖拽变成选择文字（默认开）。 */
  private smartSelection = true
  private noticeHandler: ((notice: TermNotice) => void) | undefined
  private contextMenuHandler: ((x: number, y: number) => void) | undefined
  private linkProvider: IDisposable | undefined
  private tip: HTMLElement | undefined
  /** 指针当前是否悬停在链接上（由链接层的 hover/leave 回调维护）。 */
  private linkHovered = false
  private pendingClick: PendingClick | undefined

  constructor(agentId: string, terminalId: string, sessionKey = '') {
    this.agentId = agentId
    this.terminalId = terminalId
    this.sessionKey = sessionKey
    // xterm/WebGL 延迟到首次 attach 到可见容器才创建：在隐藏节点里初始化
    // 渲染器会拿到 0x0 尺寸的 glyph atlas 与错误的 canvas 尺寸，首开就会
    // 出现「横屏」（cols 远大于 rows）甚至黑屏。
  }

  /** 首次可见挂载时创建模拟器与渲染器；返回是否新创建。 */
  private ensureTerminal(): boolean {
    if (this.terminal !== undefined) return false
    const element = document.createElement('div')
    element.className = 'znac-agent-term-screen'
    const terminal = new Terminal({
      fontFamily: TERMINAL_FONT_STACK,
      fontSize: 13,
      lineHeight: 1.0,
      letterSpacing: 0,
      minimumContrastRatio: 4.5,
      cursorBlink: true,
      scrollback: LOCAL_LIMITS.scrollback,
      // macOS 上默认只有 Option+拖拽能强制选择；打开后智能选择重放的事件才生效。
      macOptionClickForcesSelection: true,
      // OSC 8 超链接：不设时内核走 confirm() 弹窗，在 webview 里多半被吞掉。
      linkHandler: {
        activate: (_event, text) => { this.openLink(text) },
        hover: (event, text) => { this.showLinkTip(event, text) },
        leave: () => { this.hideLinkTip() },
      },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(element)
    this.element = element
    this.terminal = terminal
    this.fit = fit
    this.attachWebgl()
    terminal.onData((data) => { this.send(data) })
    // 纯文本 URL（http://…）也要能点：官方 addon 装不上，这里用内联的等价实现。
    this.linkProvider = terminal.registerLinkProvider(new WebUrlLinkProvider(terminal, {
      activate: (text) => { this.openLink(text) },
      hover: (event, text) => { this.showLinkTip(event, text) },
      leave: () => { this.hideLinkTip() },
    }))
    terminal.attachCustomKeyEventHandler((event) => this.handleKey(event))
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.scheduleFit())
    }
    return true
  }

  /* ---------------- 状态订阅（useSyncExternalStore 接口） ---------------- */

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): SessionState => this.snapshotState

  private publish(patch: Partial<SessionState>): void {
    this.snapshotState = { ...this.snapshotState, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  /* ---------------- DOM 生命周期 ---------------- */

  /** 挂到可见容器；会话被别的容器占用时先从那里摘下来。 */
  attach(host: HTMLElement): void {
    if (this.host === host) { this.terminal?.focus(); return }
    const fresh = this.ensureTerminal()
    this.host = host
    if (this.container !== null && this.element.parentElement === this.container) {
      this.container.removeChild(this.element)
    }
    host.appendChild(this.element)
    this.container = host
    host.addEventListener('mousedown', this.onMouseDownCapture, true)
    host.addEventListener('contextmenu', this.onContextMenuCapture, true)
    this.observer?.observe(host)
    // 关键：connect 之前先同步 fit 一次。PTY 按 /open 带的尺寸 spawn；若先
    // connect（此时 xterm 还是 80×24 构造默认值），TUI 按默认行数绘制，之后
    // 本地 fit 变高只放大画布、TUI 不重绘 → 界面只占半屏。
    if (host.clientWidth > 0 && host.clientHeight > 0 && this.fit !== undefined && this.terminal !== undefined) {
      try { this.fit.fit() } catch { /* 容器尚未布局时交给 rAF 兜底 */ }
      this.lastDimensions = { cols: this.terminal.cols, rows: this.terminal.rows }
    }
    this.scheduleFit()
    if (fresh) {
      // 新建的模拟器没有历史屏幕：重开传输拿一份新 snapshot 回放。
      if (this.streamLive) {
        this.publish({ phase: 'connecting' })
        void this.openStream()
      } else {
        void this.connect()
      }
    }
    this.syncTheme(host)
    this.terminal?.focus()
  }

  /** 摘下并停进停车场（进程与屏幕保留）。 */
  detach(): void {
    if (this.host !== null) {
      this.observer?.unobserve(this.host)
      this.host.removeEventListener('mousedown', this.onMouseDownCapture, true)
      this.host.removeEventListener('contextmenu', this.onContextMenuCapture, true)
    }
    this.clearPendingClick()
    this.host = null
    this.container = null
    if (parkingNode !== null && this.element !== null) parkingNode.appendChild(this.element)
  }

  private attachWebgl(): void {
    try {
      const webgl = new WebglAddon()
      // context loss 只 dispose 会让终端没有渲染器 → 永久黑屏（hermes-agent
      // #27740）；dispose 后立刻重挂一个新的 WebGL addon。
      webgl.onContextLoss(() => {
        webgl.dispose()
        if (this.webgl === webgl) this.webgl = undefined
        this.attachWebgl()
        requestAnimationFrame(() => {
          try { this.fit?.fit() } catch { /* 忽略 */ }
          this.webgl?.clearTextureAtlas()
          this.terminal?.refresh(0, (this.terminal?.rows ?? 1) - 1)
        })
      })
      this.webgl = webgl
      this.terminal?.loadAddon(webgl)
    } catch {
      this.webgl = undefined // 无 WebGL2：保留默认 DOM 渲染
    }
  }

  /** 主题 token → xterm 具体色值（容器样式由 styles.ts 的 .znac-agent-term 提供）。 */
  syncTheme(node: HTMLElement | null): void {
    const target = node ?? this.host ?? this.element
    const style = getComputedStyle(target)
    const background = style.backgroundColor
    const foreground = style.color
    if (background === '' || foreground === '' || background === 'rgba(0, 0, 0, 0)') return
    if (this.terminal === undefined) return
    this.terminal.options.theme = {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      selectionBackground: foreground,
      selectionForeground: background,
    }
  }

  /* ---------------- 传输 ---------------- */

  /** 打开（幂等）并接入 SSE 流；进程已在跑时服务端直接回快照。 */
  async connect(options: {
    restart?: boolean
    mode?: 'attach' | 'new' | 'continue' | 'resume'
    resumeTarget?: string
    cwd?: string
    /** Handoff DSH 交接文档全文（mode='new' 时注入首条 prompt）。 */
    initialPrompt?: string
  } = {}): Promise<void> {
    if (this.disposed) return
    const dims = this.currentDimensions()
    try {
      const opened = await fetch(OPEN_URL, {
        method: 'POST',
        headers: { ...GUARD },
        body: JSON.stringify({
          id: this.agentId,
          terminal: this.terminalId,
          session: this.sessionKey,
          cols: dims?.cols,
          rows: dims?.rows,
          restart: options.restart === true,
          mode: options.mode,
          resumeTarget: options.resumeTarget,
          ...(options.cwd !== undefined && options.cwd !== '' ? { cwd: options.cwd } : {}),
          ...(options.initialPrompt !== undefined && options.initialPrompt.trim() !== ''
            ? { initialPrompt: options.initialPrompt }
            : {}),
        }),
      })
      if (!opened.ok) {
        const payload = (await opened.json().catch(() => null)) as { error?: string } | null
        this.publish({ phase: 'exited', error: payload?.error ?? `open 失败（${opened.status}）` })
        return
      }
      await this.openStream()
    } catch (error) {
      this.publish({ phase: 'exited', error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * 会话动作入口（方案C 控件条）：新会话 / 继续最近 / 还原指定会话。
   * 服务端会退掉正在跑的 TUI、重新拉起登录 shell 并敲对应命令行。
   */
  async openSession(action: SessionAction, label: string): Promise<void> {
    if (this.disposed) return
    this.publish({ phase: 'connecting', error: '' })
    this.lastAction = { ...action, label }
    await this.connect(
      action.mode === 'resume'
        ? { restart: true, mode: 'resume', resumeTarget: action.resumeTarget, ...(action.cwd !== undefined ? { cwd: action.cwd } : {}) }
        : {
            restart: true,
            mode: action.mode,
            ...(action.mode === 'new' && action.initialPrompt !== undefined ? { initialPrompt: action.initialPrompt } : {}),
          },
    )
  }

  /** 最近一次会话动作（用于控件条的当前会话展示；attach 会话为空）。 */
  lastAction: { readonly mode: 'new' | 'continue' | 'resume'; readonly resumeTarget?: string; readonly label: string } | undefined

  private currentDimensions(): { cols: number; rows: number } | undefined {
    const host = this.host
    if (host === null || this.terminal === undefined || this.fit === undefined) return undefined
    if (host.clientWidth === 0 || host.clientHeight === 0) return undefined
    try { this.fit.fit() } catch { return undefined }
    return { cols: this.terminal.cols, rows: this.terminal.rows }
  }

  private async openStream(): Promise<void> {
    if (this.terminal === undefined) return
    this.controller?.abort()
    const controller = new AbortController()
    this.controller = controller
    this.streamLive = true
    const response = await fetch(STREAM_URL, {
      method: 'POST',
      headers: { ...GUARD },
      body: JSON.stringify({ id: this.agentId, terminal: this.terminalId }),
      signal: controller.signal,
    })
    if (!response.ok || response.body === null) {
      this.publish({ phase: 'reconnecting', error: `stream 失败（${response.status}）` })
      this.scheduleReconnect()
      return
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = readFrames(buffer)
        buffer = parsed.rest
        for (const frame of parsed.frames) this.applyFrame(frame)
      }
    } catch {
      // 主动断开（dispose/重连）会走 AbortError——静默即可。
    }
    this.streamLive = false
    if (controller.signal.aborted || this.disposed) return
    if (this.snapshotState.phase !== 'exited') {
      this.publish({ phase: 'reconnecting', error: '连接中断' })
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== undefined) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.disposed) return
      // 重连只重开传输，绝不 restart 进程——重复敲键会在 TUI 里执行两遍。
      void this.openStream().catch(() => this.scheduleReconnect())
    }, 1500)
  }

  private applyFrame(frame: StreamFrame): void {
    const terminal = this.terminal
    if (terminal === undefined) return
    if (frame.type === 'snapshot') {
      this.writable = frame.writable
      terminal.reset()
      terminal.resize(
        clampDimension(frame.info.cols, LOCAL_LIMITS.maxCols, 80),
        clampDimension(frame.info.rows, LOCAL_LIMITS.maxRows, 24),
      )
      // reset 会把 glyph atlas 映射清掉——重放前清一次纹理避免残影/黑屏。
      this.webgl?.clearTextureAtlas()
      terminal.write(frame.screen)
      this.publish({
        phase: frame.info.state === 'exited' ? 'exited' : 'live',
        writable: frame.writable,
        info: frame.info,
        error: frame.info.error,
      })
      this.scheduleFit()
    } else if (frame.type === 'output') {
      terminal.write(frame.data)
    } else if (frame.type === 'geometry') {
      this.applyGeometry(frame, terminal)
    } else {
      this.writable = frame.writable
      this.publish({
        phase: frame.info.state === 'exited' ? 'exited' : this.snapshotState.phase === 'connecting' ? 'live' : this.snapshotState.phase,
        writable: frame.writable,
        info: frame.info,
        error: frame.info.error,
      })
    }
  }

  /**
   * 外部终端管理器（rex）报告了块的最新尺寸：本地镜像按它来，不回推 fit。
   * 用户在 Rex 窗口里拖大小时，DSH 不能立刻把尺寸抢回去；把它记成「服务端当前
   * 尺寸」，等容器真的变了，拟合循环发现不一致才重新接管。
   */
  private applyGeometry(frame: Extract<StreamFrame, { type: 'geometry' }>, terminal: Terminal): void {
    const target = geometryTarget(frame, { cols: terminal.cols, rows: terminal.rows })
    if (target === null) return
    terminal.resize(target.cols, target.rows)
    this.lastDimensions = target
    const info = this.snapshotState.info
    if (info !== undefined && (info.cols !== target.cols || info.rows !== target.rows)) {
      this.publish({ info: { ...info, cols: target.cols, rows: target.rows } })
    }
  }

  /* ---------------- 输入与尺寸 ---------------- */

  /** 键击批量上行：8ms / 16KB 攒一批，避免粘贴大段文本时请求爆炸。 */
  private send(data: string): void {
    if (!this.writable || data.length === 0) return
    this.sendBuffer += data
    if (this.sendTimer !== undefined) return
    this.sendTimer = setTimeout(() => { void this.flushInput() }, 8)
  }

  private async flushInput(): Promise<void> {
    this.sendTimer = undefined
    const payload = this.sendBuffer
    this.sendBuffer = ''
    if (payload.length === 0 || this.disposed) return
    for (let offset = 0; offset < payload.length; offset += 16384) {
      try {
        await fetch(INPUT_URL, {
          method: 'POST',
          headers: { ...GUARD },
          body: JSON.stringify({ id: this.agentId, terminal: this.terminalId, type: 'write', data: payload.slice(offset, offset + 16384) }),
        })
      } catch {
        return // 传输断了：reconnect 循环会重建流，未确认的键击不重放。
      }
    }
  }

  /** rAF 合并的拟合循环：本地 fit → resize 终端 → 上报服务端。 */
  private scheduleFit(): void {
    if (this.fitScheduled || this.host === null || this.terminal === undefined || this.fit === undefined) return
    this.fitScheduled = true
    requestAnimationFrame(() => {
      this.fitScheduled = false
      const host = this.host
      const fit = this.fit
      const terminal = this.terminal
      if (this.disposed || host === null || fit === undefined || terminal === undefined || !this.writable) return
      if (host.clientWidth === 0 || host.clientHeight === 0) return
      try { fit.fit() } catch { return }
      const dims = { cols: terminal.cols, rows: terminal.rows }
      const last = this.lastDimensions
      if (last !== undefined && last.cols === dims.cols && last.rows === dims.rows) return
      this.lastDimensions = dims
      void fetch(INPUT_URL, {
        method: 'POST',
        headers: { ...GUARD },
        body: JSON.stringify({ id: this.agentId, terminal: this.terminalId, type: 'resize', cols: dims.cols, rows: dims.rows }),
      }).catch(() => {})
    })
  }

  /* ---------------- 链接 / 复制 / 选择 ---------------- */

  /**
   * 开关智能选择：开着时，即使程序接管了鼠标，拖拽也用于选中文字。
   * @param enabled 是否开启。
   */
  setSmartSelection(enabled: boolean): void {
    this.smartSelection = enabled
    if (!enabled) this.clearPendingClick()
  }

  /**
   * 视图用它把一次性提示（已复制 / 被拦截…）变成 toast。
   * @param handler 提示回调；传 undefined 取消。
   */
  setNoticeHandler(handler: ((notice: TermNotice) => void) | undefined): void {
    this.noticeHandler = handler
  }

  /**
   * 视图用它渲染自己的右键菜单（原生菜单会被拦掉）。
   * @param handler 回调（视口坐标）；传 undefined 取消。
   */
  setContextMenuHandler(handler: ((x: number, y: number) => void) | undefined): void {
    this.contextMenuHandler = handler
  }

  /** 当前是否有选区。 */
  hasSelection(): boolean {
    return this.terminal?.hasSelection() ?? false
  }

  /** 全选屏幕与回滚缓冲。 */
  selectAll(): void {
    this.terminal?.selectAll()
    this.terminal?.focus()
  }

  /**
   * 把当前选区写进系统剪贴板。
   * @returns 有选区且写入成功时为 true。
   */
  async copySelection(): Promise<boolean> {
    const text = this.terminal?.getSelection() ?? ''
    if (text === '') return false
    const ok = await writeClipboard(text)
    this.notify(ok ? 'copied' : 'copyFailed')
    this.terminal?.focus()
    return ok
  }

  /**
   * 读系统剪贴板并粘进终端（需要浏览器授权）。
   * @returns 读取并粘贴成功时为 true。
   */
  async pasteClipboard(): Promise<boolean> {
    const terminal = this.terminal
    if (terminal === undefined) return false
    try {
      const text = await navigator.clipboard.readText()
      if (text !== '') terminal.paste(text)
      terminal.focus()
      return true
    } catch {
      this.notify('pasteFailed')
      terminal.focus()
      return false
    }
  }

  private notify(notice: TermNotice): void {
    this.noticeHandler?.(notice)
  }

  private openLink(text: string): void {
    const result = openWebUrl(text)
    if (result === 'unsafe') this.notify('linkBlocked')
    else if (result === 'blocked') this.notify('linkOpenFailed')
  }

  /**
   * 自定义按键：有选区时接管复制、全选与粘贴，其余一律放行给内核。
   * @param event 键盘事件。
   * @returns 返回 false 表示内核不要处理这次按键。
   */
  private handleKey(event: KeyboardEvent): boolean {
    if (event.type !== 'keydown') return true
    if (event.altKey || !(event.ctrlKey || event.metaKey)) return true
    const key = event.key.toLowerCase()
    if (key === 'c' && (event.metaKey || event.shiftKey)) {
      // 没有选区就放行：Ctrl+C 得继续当「中断」发给 TUI。
      if (!this.hasSelection()) return true
      event.preventDefault()
      void this.copySelection()
      return false
    }
    if (key === 'v' && event.ctrlKey && event.shiftKey) {
      event.preventDefault()
      void this.pasteClipboard()
      return false
    }
    if (key === 'a' && event.metaKey) {
      event.preventDefault()
      this.selectAll()
      return false
    }
    return true
  }

  private showLinkTip(event: MouseEvent, text: string): void {
    this.linkHovered = true
    const root = this.terminal?.element
    if (root === undefined) return
    let tip = this.tip
    if (tip === undefined) {
      // xterm-hover 是内核约定的浮层 class：带上它，鼠标事件不会穿透去激活别的链接。
      tip = document.createElement('div')
      tip.className = 'znac-term-tip xterm-hover'
      tip.setAttribute('role', 'tooltip')
      root.appendChild(tip)
      this.tip = tip
    }
    tip.textContent = text
    tip.style.display = 'block'
    const rect = root.getBoundingClientRect()
    const maxLeft = Math.max(0, root.clientWidth - tip.offsetWidth - 8)
    const left = Math.max(0, Math.min(event.clientX - rect.left + 8, maxLeft))
    const top = Math.max(0, event.clientY - rect.top - 28)
    tip.style.left = `${String(left)}px`
    tip.style.top = `${String(top)}px`
  }

  private hideLinkTip(): void {
    this.linkHovered = false
    if (this.tip !== undefined) this.tip.style.display = 'none'
  }

  /** xterm 的屏幕层（选区与鼠标上报都发生在它上面）。 */
  private screenElement(): Element | null {
    return this.element instanceof Element ? this.element.querySelector('.xterm-screen') : null
  }

  private clearPendingClick(): void {
    document.removeEventListener('mousemove', this.onMouseMoveCapture, true)
    document.removeEventListener('mouseup', this.onMouseUpCapture, true)
    this.pendingClick = undefined
  }

  /**
   * 鼠标追踪型 TUI（claude / codex / lazygit…）会吃掉拖选，xterm 只认
   * macOS 的 Option 或其它平台的 Shift。这里在捕获阶段把左键按下拦下来，
   * 再带着修饰键重放给 xterm，让它自己开始选择；没拖出选区时把点击补发给 TUI。
   */
  private readonly onMouseDownCapture = (event: MouseEvent): void => {
    if (!this.smartSelection || !event.isTrusted || event.button !== 0) return
    const terminal = this.terminal
    const screen = this.screenElement()
    if (terminal === undefined || screen === null) return
    // 鼠标追踪没开：xterm 自己就能拖选，别插手（也避免误伤滚动条）。
    if (terminal.modes.mouseTrackingMode === 'none') return
    const target = event.target
    if (!(target instanceof Element) || !screen.contains(target)) return
    this.clearPendingClick()
    this.pendingClick = { x: event.clientX, y: event.clientY, target, source: event, moved: false, onLink: this.linkHovered }
    document.addEventListener('mousemove', this.onMouseMoveCapture, true)
    document.addEventListener('mouseup', this.onMouseUpCapture, true)
    event.stopPropagation()
    target.dispatchEvent(cloneMouseEvent('mousedown', event, { altKey: true, shiftKey: true }))
  }

  private readonly onMouseMoveCapture = (event: MouseEvent): void => {
    const pending = this.pendingClick
    if (pending === undefined) return
    if (Math.abs(event.clientX - pending.x) > 3 || Math.abs(event.clientY - pending.y) > 3) pending.moved = true
  }

  private readonly onMouseUpCapture = (event: MouseEvent): void => {
    const pending = this.pendingClick
    this.clearPendingClick()
    if (pending === undefined || pending.moved) return
    // 拖出了选区（或双击/三击选中词句）就是选字，不补发点击。
    if (!event.isTrusted || this.terminal?.hasSelection() !== false) return
    // 按在链接上：真实 mouseup 已经激活过一次链接（强制选择那次 mousedown 也到了
    // Linkifier），再补发一遍点击会把它打开两次；TUI 少收这一次点击可以接受。
    if (pending.onLink) return
    window.setTimeout(() => {
      if (this.disposed) return
      pending.target.dispatchEvent(cloneMouseEvent('mousedown', pending.source, {}))
      pending.target.dispatchEvent(cloneMouseEvent('mouseup', pending.source, { buttons: 0 }))
    }, 0)
  }

  private readonly onContextMenuCapture = (event: MouseEvent): void => {
    const root = this.element
    const target = event.target
    if (!(root instanceof Element) || !(target instanceof Element) || !root.contains(target)) return
    if (target.closest('.znac-term-menu, .znac-term-tip') !== null) return
    const x = event.clientX
    const y = event.clientY
    const handler = this.contextMenuHandler
    // 不弹原生菜单；xterm 自己的冒泡处理（右键选词）照常走。
    if (handler !== undefined) event.preventDefault()
    window.setTimeout(() => {
      if (this.disposed) return
      this.releaseTextarea()
      handler?.(x, y)
    }, 0)
  }

  /**
   * xterm 右键后把隐藏 textarea 挪到光标处并永远留在那里（20×20 的透明层会吞掉
   * 之后的 mousedown），这里把它复位。
   */
  private releaseTextarea(): void {
    const textarea = this.terminal?.textarea
    if (textarea === undefined) return
    textarea.style.width = ''
    textarea.style.height = ''
    textarea.style.left = ''
    textarea.style.top = ''
    textarea.style.zIndex = ''
    textarea.value = ''
    this.terminal?.focus()
  }

  /** 主动请求重启进程（重新敲一遍启动命令）。 */
  async restart(): Promise<void> {
    if (this.disposed) return
    this.publish({ phase: 'connecting', error: '' })
    await this.connect({ restart: true })
  }

  /** 只断传输与 DOM；进程留给服务端（插件卸载才统一回收）。 */
  dispose(): void {
    this.disposed = true
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    if (this.sendTimer !== undefined) clearTimeout(this.sendTimer)
    this.controller?.abort()
    this.observer?.disconnect()
    this.clearPendingClick()
    this.linkProvider?.dispose()
    this.linkProvider = undefined
    this.tip?.remove()
    this.tip = undefined
    this.detach()
    this.terminal?.dispose()
    this.terminal = undefined
    this.fit = undefined
    this.streamLive = false
  }
}

/** PTY 复合键 → 会话注册表：进程与屏幕状态跨 React 挂载存活（方案A 每个DSH会话独立实例）。 */
const sessions = new Map<string, AgentTerminalSession>()

/** PTY 复合键：同一 agent 在不同 DSH 会话里是完全独立的实例。 */
export function compositeTerminalId(sessionId: string, agentId: string): string {
  return `${sessionId}:${agentId}`
}

/** 取（或建）一个「DSH会话×agent」的终端会话；sessionKey 用于宿主解析工作区目录。 */
export function acquireSession(agentId: string, sessionKey = ''): AgentTerminalSession {
  const terminalId = compositeTerminalId(sessionKey, agentId)
  const existing = sessions.get(terminalId)
  if (existing !== undefined) {
    // sessionKey 必须跟随当前会话：切到其它工作区的会话时更新 key，
    // 否则后续 /open、/sessions 都按旧工作区解析 cwd（默认工作区不跟随的根因）。
    if (sessionKey !== '') existing.sessionKey = sessionKey
    return existing
  }
  const session = new AgentTerminalSession(agentId, terminalId, sessionKey)
  sessions.set(terminalId, session)
  return session
}

/** 插件卸载时统一回收（client apply 的 ctx.effect 用）。 */
export function disposeAllSessions(): void {
  for (const session of sessions.values()) session.dispose()
  sessions.clear()
}

/** 拉取某 agent 在当前工作区下的历史会话（历史▾ 菜单数据源；cwd 直传供工作区看板用）。 */
export async function listSessions(agentId: string, sessionKey: string, cwd?: string): Promise<CliSessionEntry[]> {
  const response = await fetch(SESSIONS_URL, {
    method: 'POST',
    headers: { ...GUARD },
    body: JSON.stringify({ id: agentId, session: sessionKey, ...(cwd !== undefined && cwd !== '' ? { cwd } : {}) }),
  })
  if (!response.ok) throw new Error(`sessions ${response.status}`)
  const payload = (await response.json()) as { ok?: boolean; sessions?: CliSessionEntry[] }
  return Array.isArray(payload.sessions) ? payload.sessions : []
}

/** 轮询宿主 /state：agentId → {state}，驱动下拉圆点；同时带回当前会话的工作区 cwd。 */
export async function fetchStates(sessionKey = ''): Promise<{ terminals: Record<string, { state: string }>; cwd: string }> {
  const response = await fetch(STATE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-zn-agent-client': '1' },
    body: JSON.stringify({ session: sessionKey }),
  })
  if (!response.ok) throw new Error(`state ${String(response.status)}`)
  const payload = (await response.json()) as { ok?: boolean; terminals?: Record<string, { state: string }>; cwd?: string }
  if (payload.ok !== true || payload.terminals === undefined) throw new Error('state unavailable')
  return { terminals: payload.terminals, cwd: payload.cwd ?? '' }
}
