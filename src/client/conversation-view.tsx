/**
 * 主会话区的「CLI Agent」视图（dsh-agents-cli 同款架构）。
 *
 * 注册 `conversation.view` 槽位（billion-context 的上下文视图同款机制）。
 * 终端传输是插件自己的宿主路由（agent-stream.ts）：服务端持有 PTY 并负责
 * 「启动命令只敲一次」，浏览器侧 xterm 只管渲染/键击/拟合。终端实例按
 * 「DSH会话×agent」复合键隔离：同一 agent 在不同 DSH 会话里
 * 是完全独立的实例，切芯片/挂卸视图都不会杀进程或重复敲键。
 * @module dsh-plugin-zn-agent-client/client/conversation-view
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime, PropsLocale, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfigFormController, ConfigSnapshot } from './config-form.ts'
import { acquireSession, fetchStates, listSessions, GUARD, type AgentTerminalSession, type CliSessionEntry, type TermNotice } from './agent-stream.ts'
import { readAgents } from './shell-overlay.tsx'
import type { AgentEntry } from './shell-overlay.tsx'
import type { TemplateFace } from './shell-overlay.tsx'
import { getExternalOpener } from './remote-external.ts'
import { compositeTerminalId } from './agent-stream.ts'

/** 终端徽标文案：PTY = 插件自己的子进程；herdr / rex = 复用本机终端管理器里的 pane / block。 */
const BACKEND_LABELS: Record<'pty' | 'herdr' | 'rex', string> = { pty: 'PTY', herdr: 'herdr', rex: 'rex' }

/** 读页面明暗方案（只用于在切换时触发主题重读）。 */
function useColorScheme(): 'dark' | 'light' {
  const [scheme, setScheme] = useState<'dark' | 'light'>(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  )
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (event: MediaQueryListEvent): void => { setScheme(event.matches ? 'dark' : 'light') }
    query.addEventListener('change', onChange)
    return () => { query.removeEventListener('change', onChange) }
  }, [])
  return scheme
}

/** conversation.view 是会话作用域槽位，运行时附带 sessionId。 */
type ConvProps = PropsRuntime<'conversation.view'> &
  PropsLocale<'settings.znAgentClient'> &
  InjectFace<TemplateFace> & { readonly pluginCtx: Context }

/**
 * 注册主区视图：id znacp-terminal，排在上下文视图之后。
 * @param ctx - 客户端上下文。
 * @param controller - 配置表单控制器（读 agent 列表）。
 */
export function registerConversationView(ctx: Context, controller: ConfigFormController): void {
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'znacp-terminal',
    order: 35,
    label: () => 'CLI Agent',
    locale: 'settings.znAgentClient',
    inject: () => controller.inject(),
  }, (props) => <AgentTerminalView {...props} pluginCtx={ctx} />))
}

type ViewProps = ConvProps & { readonly pluginCtx: Context; readonly sessionId: string }

/** 一个终端目标：agent TUI。 */
interface TermTarget {
  readonly id: string
  readonly displayName: string
}

/**
 * 视图主体：芯片行 + 内嵌 xterm。会话未就绪或无 agent 时给占位文案。
 */
export function AgentTerminalView(props: ViewProps): React.ReactElement {
  const { t, useTemplateConfig, sessionId } = props
  // 注入面的 hooks 舱位以 use<Name> 选择器钩子到达（见 InjectFace 契约）。
  const agents = useTemplateConfig((state: ConfigSnapshot) => readAgents(state.value))
  // Handoff DSH：设置页开关（默认提取式；开启后准备阶段先走本地 LLM 网关压缩）。
  const handoffLlm = useTemplateConfig((state: ConfigSnapshot) => state.value.handoffLlm === true)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const targets = useMemo<TermTarget[]>(() => agents.map((agent: AgentEntry) => ({
    id: agent.id,
    displayName: agent.displayName,
  })), [agents])

  const active = targets.find((target: TermTarget) => target.id === selectedId) ?? targets[0]

  if (targets.length === 0) return <div className="znac-view" data-znacp-cli-view="true"><p className="znac-view-empty">{t('view.empty')}</p></div>

  return (
    <div className="znac-view" data-znacp-cli-view="true">
      {active !== undefined && (
        <SessionArea
          key={active.id}
          agentId={active.id}
          sessionId={sessionId}
          displayName={active.displayName}
          t={t}
          targets={targets}
          selectedId={active.id}
          onSelect={(id) => { setSelectedId(id) }}
          handoffLlm={handoffLlm}
        />
      )}
    </div>
  )
}

/** 方案C+ 会话区：agent 下拉（运行状态点）+ 会话控件条（新会话/Handoff/历史▾）+ 内嵌终端。 */
function SessionArea(props: {
  agentId: string
  sessionId: string
  displayName: string
  t: (key: never) => string
  targets: readonly TermTarget[]
  selectedId: string
  onSelect: (agentId: string) => void
  /** 设置页的 Handoff DSH LLM 开关。 */
  handoffLlm: boolean
}): React.ReactElement {
  const { agentId, sessionId, displayName, targets, selectedId, onSelect } = props
  // t 的键类型由 LocaleNamespaceMap 推导，运行时只是查表函数。
  const t = props.t as (key: string) => string

/** 从粘贴的恢复命令里认出 resume 目标；认不出返回 null（看板复制命令与之互相独立）。 */
function parseResumeCommand(text: string): { mode: 'resume'; resumeTarget: string } | { mode: 'continue' } | null {
  const flag = text.match(/(?:^|\s)(?:-r|--resume|-S)\s+([^\s]+)/)
  if (flag !== null && (flag[1] ?? '') !== '') return { mode: 'resume', resumeTarget: flag[1] ?? '' }
  const uuid = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
  if (uuid !== null) return { mode: 'resume', resumeTarget: uuid[0] }
  if (/(?:^|\s)(?:-c|--continue)\b/.test(text)) return { mode: 'continue' }
  return null
}

/** ISO 时间 → 本地 "MM-DD HH:mm"（解析失败原样返回）。 */
function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

  const [session, setSession] = useState<AgentTerminalSession | null>(null)
  const [histOpen, setHistOpen] = useState(false)
  // 粘贴恢复命令输入框（与看板的复制命令互相独立：这里解析任意粘贴文本）。
  const [resumeInput, setResumeInput] = useState('')
  const [histState, setHistState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const [histItems, setHistItems] = useState<readonly CliSessionEntry[]>([])
  const histRef = useRef<HTMLDivElement | null>(null)
  const [agentStates, setAgentStates] = useState<Record<string, string>>({})
  // 显式启动记录：只有人点过「＋新会话/历史/继续」或实例确实在跑，才挂终端；
  // 防止首次打开视图就静默 spawn 一个 PTY 新会话（会话膨胀的根源）。
  const [launchedIds, setLaunchedIds] = useState<ReadonlySet<string>>(new Set())
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setSession(acquireSession(agentId, sessionId))
  }, [agentId, sessionId])

  // 智能选择：开着时，即使程序接管了鼠标，拖拽也用于选中文字（实现见 agent-stream.ts）。
  const [smartSelection, setSmartSelection] = useState(true)
  useEffect(() => {
    session?.setSmartSelection(smartSelection)
  }, [session, smartSelection])

  // 轮询 /state：绿点=有实例运行，红点=无实例（含退出）。切 agent 不停轮询，
  // 让下拉列表里的其它 agent 状态保持新鲜（视图卸载才停）。sessionKey 随
  // sessionId 变化重建轮询：工作区 cwd 立刻跟随当前会话刷新。
  const [workspaceCwd, setWorkspaceCwd] = useState('')
  useEffect(() => {
    let alive = true
    const poll = (): void => {
      void fetchStates(sessionId).then(({ terminals, cwd }) => {
        if (!alive) return
        const next: Record<string, string> = {}
        for (const [id, status] of Object.entries(terminals)) next[id] = status.state
        setAgentStates(next)
        if (cwd !== '') setWorkspaceCwd(cwd)
      }).catch(() => { /* 轮询失败保持上次状态 */ })
    }
    poll()
    const timer = window.setInterval(poll, 4000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [sessionId])

  // 历史菜单/agent 下拉打开时点外部/按 Esc 都关闭（与 ACP 弹框同一套交互约定）。
  useEffect(() => {
    if (!histOpen && !pickerOpen) return
    const onDown = (event: MouseEvent): void => {
      const node = event.target
      if (!(node instanceof Node)) return
      if (histOpen && histRef.current !== null && !histRef.current.contains(node)) setHistOpen(false)
      if (pickerOpen && pickerRef.current !== null && !pickerRef.current.contains(node)) setPickerOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { setHistOpen(false); setPickerOpen(false) }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [histOpen, pickerOpen])

  const state = useSyncExternalStore(
    useMemo(() => (callback: () => void) => session?.subscribe(callback) ?? (() => {}), [session]),
    useMemo(() => () => session?.getSnapshot(), [session]),
  )

  const loadHistory = (): void => {
    setHistOpen(true)
    if (histState === 'loading') return
    setHistState('loading')
    void listSessions(agentId, sessionId).then((items) => {
      setHistItems(items)
      setHistState('ready')
    }).catch(() => { setHistState('failed') })
  }

  // 历史弹层用 Popover API 渲染到顶层：会话视图所在 tab 面板有 overflow 裁剪，
  // absolute 弹层会被截断（见过 「Qoder CL…」 被切）。不支持时回落 absolute 定位。
  const histPopRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = histPopRef.current
    if (el === null) return
    if (!histOpen) {
      if (typeof el.hidePopover === 'function') { try { el.hidePopover() } catch { /* 本来就没开 */ } }
      return
    }
    el.setAttribute('popover', 'manual')
    if (typeof el.showPopover !== 'function') return
    const position = (): void => {
      const btn = histRef.current?.querySelector('button')
      const rect = btn?.getBoundingClientRect()
      if (rect === undefined) return
      const width = Math.max(320, Math.min(480, Math.round(rect.width) + 40))
      el.style.width = `${width}px`
      el.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`
      el.style.top = `${rect.bottom + 4}px`
    }
    position()
    try { el.showPopover() } catch { /* 重复打开等情况忽略 */ }
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      try { el.hidePopover() } catch { /* 本来就没开 */ }
    }
  }, [histOpen])

  const runAction = (action: { mode: 'new'; initialPrompt?: string } | { mode: 'continue' } | { mode: 'resume'; resumeTarget: string }, label: string): void => {
    setHistOpen(false)
    setLaunchedIds((prev) => { const next = new Set(prev); next.add(agentId); return next })
    showToast(action.mode === 'new' ? t('view.newCreated') : label)
    void session?.openSession(action, label)
  }

  /* ---- Handoff DSH：只读交接当前 DSH 会话 → 预览文档 → 启动 CLI 新会话 ---- */
  interface HandoffPreview {
    phase: 'confirm' | 'loading' | 'ready' | 'failed'
    doc: string
    mode: 'extract' | 'llm'
    llmFallback: boolean
    chars: number
  }
  const [handoff, setHandoff] = useState<HandoffPreview | null>(null)

  // LLM 模式先确认（要花钱、更慢）；提取式直接生成。
  const prepareHandoff = (mode: 'extract' | 'llm'): void => {
    if (mode === 'llm') {
      setHandoff({ phase: 'confirm', doc: '', mode, llmFallback: false, chars: 0 })
      return
    }
    void runPrepare(mode)
  }

  const runPrepare = (mode: 'extract' | 'llm'): void => {
    setHandoff({ phase: 'loading', doc: '', mode, llmFallback: false, chars: 0 })
    void fetch('/api/zn-agent-client/handoff-prepare', {
      method: 'POST',
      headers: { ...GUARD },
      body: JSON.stringify({ session: sessionId, mode }),
    }).then(async (response) => {
      const payload = (await response.json().catch(() => null)) as { ok?: boolean; doc?: string; chars?: number; llmFallback?: boolean; error?: string } | null
      if (!response.ok || payload === null || payload.ok !== true || typeof payload.doc !== 'string') {
        throw new Error(payload?.error ?? `handoff-prepare 失败（${response.status}）`)
      }
      setHandoff({ phase: 'ready', doc: payload.doc, mode, llmFallback: payload.llmFallback === true, chars: payload.chars ?? payload.doc.length })
    }).catch(() => {
      setHandoff({ phase: 'failed', doc: '', mode, llmFallback: false, chars: 0 })
    })
  }

  const shortId = (id: string): string => id.length > 8 ? id.slice(0, 8) : id
  const last = session?.lastAction
  const curId = last?.resumeTarget !== undefined ? shortId(last.resumeTarget) : undefined
  const statusText = last !== undefined
    ? last.label
    : state !== undefined && state.phase !== 'connecting' ? t('view.labelAttach') : ''
  // 工作区标签优先显示当前会话的工作区（/state 实时解析、跟随切换）；
  // 拿不到时退回已挂载 PTY 实例的启动目录。
  const cwd = workspaceCwd !== '' ? workspaceCwd : state?.info?.cwd ?? ''
  // 在外部终端打开（特性探测：远端挂载失败时按钮不出现）。
  const externalOpener = getExternalOpener()
  const [externalState, setExternalState] = useState<'idle' | 'opening' | 'opened' | 'failed'>('idle')
  // 操作反馈 toast（示意图方案C 的右下角轻提示，2.2s 自动消失）。
  const [toast, setToast] = useState('')
  const toastTimer = useRef<number | undefined>(undefined)
  const showToast = (message: string): void => {
    setToast(message)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => { setToast('') }, 2200)
  }
  // 终端的一次性提示（已复制 / 复制失败 / 链接被拦…）走同一个 toast。
  const showNotice = (notice: TermNotice): void => {
    const key = notice === 'copied' ? 'term.copied'
      : notice === 'copyFailed' ? 'term.copyFailed'
      : notice === 'pasteFailed' ? 'term.pasteFailed'
      : notice === 'linkBlocked' ? 'term.linkBlocked'
      : 'term.linkOpenFailed'
    showToast(t(key))
  }

  return (
    <div className="znac-view-sesarea">
      <div className="znac-view-topbar" role="toolbar" aria-label={t('view.sessions')}>
        <AgentDropdown
          targets={targets}
          selectedId={selectedId}
          states={Object.fromEntries(targets.map((target: TermTarget) => [target.id, agentStates[compositeTerminalId(sessionId, target.id)] ?? 'none']))}
          pickerOpen={pickerOpen}
          setPickerOpen={setPickerOpen}
          pickerRef={pickerRef}
          onSelect={(id) => {
            setPickerOpen(false)
            if (id !== selectedId) showToast(t('view.switchedTo') + (targets.find((target: TermTarget) => target.id === id)?.displayName ?? ''))
            onSelect(id)
          }}
          t={t}
        />
        <span className="znac-view-spacer" />
        <span className="znac-view-seslabel">{t('view.sessionLabel')}</span>
        <button
          type="button"
          className="znac-view-sbtn"
          data-kind="primary"
          disabled={session === null}
          onClick={() => { runAction({ mode: 'new' }, t('view.labelNew')) }}
        >
          {t('view.newSession')}
        </button>
        <button
          type="button"
          className="znac-view-sbtn"
          onClick={() => { prepareHandoff(props.handoffLlm ? 'llm' : 'extract') }}
        >
          {t('view.handoff')}
        </button>
        <div className="znac-view-histwrap" ref={histRef}>
          <button
            type="button"
            className="znac-view-sbtn"
            aria-expanded={histOpen}
            onClick={() => { if (histOpen) setHistOpen(false); else loadHistory() }}
          >
            {t('view.history')} ▾
          </button>
          {histOpen && (
            <div className="znac-view-hist" role="menu" aria-label={t('view.history')} ref={histPopRef}>
              {histState === 'loading' && <div className="znac-view-hist-empty">{t('view.historyLoading')}</div>}
              {histState === 'failed' && <div className="znac-view-hist-empty">{t('view.historyFailed')}</div>}
              {histState === 'ready' && histItems.length === 0 && <div className="znac-view-hist-empty">{t('view.historyEmpty')}</div>}
              {histState === 'ready' && histItems.map((item: CliSessionEntry) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className="znac-view-hist-item"
                  onClick={() => { runAction({ mode: 'resume', resumeTarget: item.id, ...(item.cwd !== undefined && item.cwd !== '' ? { cwd: item.cwd } : {}) }, `${t('view.labelResume')} ${shortId(item.id)}`) }}
                >
                  <span className="znac-view-hist-summary">{item.summary}</span>
                  <span className="znac-view-hist-meta">{formatTime(item.updatedAt)}</span>
                  <span className="znac-view-hist-id">{shortId(item.id)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <input
          className="znac-view-resumein"
          type="text"
          value={resumeInput}
          placeholder={t('view.resumePasteHint')}
          onChange={(event) => { setResumeInput(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || resumeInput.trim() === '') return
            const parsed = parseResumeCommand(resumeInput.trim())
            if (parsed === null) {
              showToast(t('view.resumeInvalid'))
              return
            }
            setResumeInput('')
            if (parsed.mode === 'continue') runAction({ mode: 'continue' }, t('view.labelContinue'))
            else runAction({ mode: 'resume', resumeTarget: parsed.resumeTarget }, `${t('view.labelResume')} ${shortId(parsed.resumeTarget)}`)
          }}
        />
      </div>
      <div className="znac-view-sesbar">
        <span className="znac-view-seslabel">{t('view.currentSession')}</span>
        <span className="znac-view-sesid">{curId ?? '—'}{statusText !== '' ? ` · ${statusText}` : ''}</span>
        {cwd !== '' && <span className="znac-view-sescwd">{t('view.workspace')}: {cwd}</span>}
        <span className="znac-view-spacer" />
        <button
          type="button"
          className="znac-view-sbtn"
          data-active={smartSelection ? 'true' : 'false'}
          aria-pressed={smartSelection}
          disabled={session === null}
          title={t('term.selectModeHint')}
          onClick={() => { setSmartSelection(!smartSelection) }}
        >
          {t('term.selectMode')}
        </button>
        {externalOpener !== undefined && (
          <button
            type="button"
            className="znac-view-external"
            data-state={externalState}
            disabled={externalState === 'opening'}
            aria-label={t('view.externalOpen')}
            onClick={() => {
              const open = getExternalOpener()
              if (open === undefined) return
              setExternalState('opening')
              void open(sessionId, agentId).then((result) => {
                setExternalState(result?.opened === true ? 'opened' : 'failed')
              }).catch(() => { setExternalState('failed') })
            }}
          >
            {t(externalState === 'opening' ? 'view.externalOpening' : externalState === 'opened' ? 'view.externalOpened' : externalState === 'failed' ? 'view.externalFailed' : 'view.externalOpen')}
          </button>
        )}
      </div>
      <EmbeddedTerminal
        session={session}
        active={agentStates[compositeTerminalId(sessionId, agentId)] === 'running' || launchedIds.has(agentId)}
        idleHint={t('view.idleHint')}
        displayName={displayName}
        launchingLabel={t('view.launching')}
        exitedLabel={t('view.exited')}
        errorLabel={t('view.error')}
        restartLabel={t('view.restart')}
        t={t}
        onNotice={showNotice}
      />
      {toast !== '' && <div className="znac-view-toast" role="status">{toast}</div>}
      {handoff !== null && (
        <div
          className="znac-ho-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('view.handoffTitle')}
        >
          <div className="znac-ho-card">
            <div className="znac-ho-head">
              <span className="znac-ho-title">{t('view.handoffTitle')}</span>
              {handoff.phase === 'ready' && (
                <span className="znac-ho-meta">
                  {handoff.mode === 'llm' ? t('view.handoffModeLlm') : t('view.handoffModeExtract')}
                  {handoff.llmFallback ? ` · ${t('view.handoffLlmFallback')}` : ''}
                  {` · ${handoff.chars}`}
                </span>
              )}
              <button type="button" className="znac-ho-close" aria-label={t('view.handoffCancel')} onClick={() => { setHandoff(null) }}>×</button>
            </div>
            {handoff.phase === 'confirm' && (
              <div className="znac-ho-note">
                <p>{t('view.handoffConfirmLlm')}</p>
                <div className="znac-ho-actions">
                  <button type="button" className="znac-view-sbtn" onClick={() => { runPrepare('extract') }}>{t('view.handoffUseExtract')}</button>
                  <span className="znac-view-spacer" />
                  <button type="button" className="znac-view-sbtn" onClick={() => { setHandoff(null) }}>{t('view.handoffCancel')}</button>
                  <button
                    type="button"
                    className="znac-view-sbtn"
                    data-kind="primary"
                    onClick={() => { runPrepare('llm') }}
                  >
                    {t('view.handoffConfirmLlmRun')}
                  </button>
                </div>
              </div>
            )}
            {handoff.phase === 'loading' && <p className="znac-ho-note">{t('view.handoffPreparing')}</p>}
            {handoff.phase === 'failed' && (
              <div className="znac-ho-note">
                <p>{t('view.handoffFailed')}</p>
                <button type="button" className="znac-view-sbtn" onClick={() => { prepareHandoff(handoff.mode) }}>{t('view.handoffRetry')}</button>
              </div>
            )}
            {handoff.phase === 'ready' && (
              <>
                <pre className="znac-ho-doc">{handoff.doc}</pre>
                <div className="znac-ho-actions">
                  <button
                    type="button"
                    className="znac-view-sbtn"
                    onClick={() => { prepareHandoff(handoff.mode === 'llm' ? 'extract' : 'llm') }}
                  >
                    {handoff.mode === 'llm' ? t('view.handoffRegenExtract') : t('view.handoffRegenLlm')}
                  </button>
                  <span className="znac-view-spacer" />
                  <button type="button" className="znac-view-sbtn" onClick={() => { setHandoff(null) }}>{t('view.handoffCancel')}</button>
                  <button
                    type="button"
                    className="znac-view-sbtn"
                    data-kind="primary"
                    onClick={() => {
                      const doc = handoff.doc
                      setHandoff(null)
                      runAction({ mode: 'new', initialPrompt: doc }, t('view.handoffLaunch'))
                    }}
                  >
                    {t('view.handoffLaunch')}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** agent 下拉按钮 + 菜单：绿点=实例运行中，红点=无实例。切换不杀其它 agent 的会话。 */
function AgentDropdown(props: {
  targets: readonly TermTarget[]
  selectedId: string
  states: Record<string, string>
  pickerOpen: boolean
  setPickerOpen: (open: boolean) => void
  pickerRef: React.RefObject<HTMLDivElement | null>
  onSelect: (agentId: string) => void
  t: (key: string) => string
}): React.ReactElement {
  const { targets, selectedId, states, pickerOpen, setPickerOpen, pickerRef, onSelect, t } = props
  const active = targets.find((target: TermTarget) => target.id === selectedId)
  const dotFor = (id: string): string => states[id] === 'running' ? 'running' : 'none'
  return (
    <div className="znac-view-agentwrap" ref={pickerRef as React.RefObject<HTMLDivElement>}>
      <button
        type="button"
        className="znac-view-agentbtn"
        aria-haspopup="menu"
        aria-expanded={pickerOpen}
        aria-label={t('view.agentPicker')}
        onClick={() => { setPickerOpen(!pickerOpen) }}
      >
        <span className="znac-view-dot" data-state={active === undefined ? 'none' : dotFor(active.id)} />
        {active?.displayName ?? ''}
        <span className="znac-view-caret">▾</span>
      </button>
      {pickerOpen && (
        <div className="znac-view-agentmenu" role="menu" aria-label={t('view.agentPicker')}>
          {targets.map((target: TermTarget) => (
            <button
              key={target.id}
              type="button"
              role="menuitem"
              className="znac-view-agentitem"
              data-active={target.id === selectedId}
              onClick={() => { onSelect(target.id) }}
            >
              <span className="znac-view-dot" data-state={dotFor(target.id)} />
              <span className="znac-view-agentname">{target.displayName}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** 内嵌终端：DOM 挂载 + 状态订阅；会话对象由 SessionArea 持有并传入。 */
export function EmbeddedTerminal(props: {
  session: AgentTerminalSession | null
  /** 实例在跑或人显式点过启动动作时才为 true——false 时只渲染空态，不连 /open。 */
  active: boolean
  idleHint: string
  displayName: string
  launchingLabel: string
  exitedLabel: string
  errorLabel: string
  restartLabel: string
  /** 文案查表（右键菜单用）。 */
  t: (key: string) => string
  /** 终端的一次性提示（已复制 / 被拦截…）。 */
  onNotice: (notice: TermNotice) => void
}): React.ReactElement {
  const { session, active, idleHint, displayName, launchingLabel, exitedLabel, errorLabel, restartLabel, t, onNotice } = props
  const scheme = useColorScheme()
  // 右键菜单：clientX/Y 是点击位置，left/top 是相对定位父节点的落点（见下方 useLayoutEffect）。
  const [menu, setMenu] = useState<{ clientX: number; clientY: number; left: number; top: number; canCopy: boolean } | null>(null)
  const termRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  // onNotice 每轮渲染都是新函数：用 ref 存，注册的回调就只跟 session 走（否则菜单一开就被 cleanup 关掉）。
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice

  const state = useSyncExternalStore(
    useMemo(() => (callback: () => void) => session?.subscribe(callback) ?? (() => {}), [session]),
    useMemo(() => () => session?.getSnapshot(), [session]),
  )
  const exited = state?.phase === 'exited'
  const exitError = state?.error ?? ''

  // DOM 挂载 + 主题同步（暗/亮切换时重读 token 颜色）。
  const hostRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    // 退出时卸载旧画面并 detach，避免红色 exited 状态下仍显示一份可误操作的陈旧 CLI。
    if (!active || exited) return
    const node = hostRef.current
    if (session === null || node === null) return
    session.attach(node)
    session.syncTheme(node)
    return () => { session.detach() }
  }, [session, scheme, active, exited])

  // 终端 → 视图：一次性提示 + 右键菜单。
  useEffect(() => {
    if (session === null) return
    session.setNoticeHandler((notice) => { noticeRef.current(notice) })
    session.setContextMenuHandler((clientX, clientY) => {
      setMenu({ clientX, clientY, left: clientX, top: clientY, canCopy: session.hasSelection() })
    })
    return () => {
      session.setNoticeHandler(undefined)
      session.setContextMenuHandler(undefined)
      setMenu(null)
    }
  }, [session])

  // 菜单落在点到的位置，并夹在终端面板内（面板 overflow:hidden，会裁掉越界部分）。
  useLayoutEffect(() => {
    if (menu === null) return
    const node = menuRef.current
    const pane = termRef.current
    if (node === null || pane === null) return
    const paneRect = pane.getBoundingClientRect()
    const parent = node.offsetParent instanceof Element ? node.offsetParent : pane
    const parentRect = parent.getBoundingClientRect()
    const clientX = Math.max(paneRect.left + 4, Math.min(menu.clientX, paneRect.right - node.offsetWidth - 4))
    const clientY = Math.max(paneRect.top + 4, Math.min(menu.clientY, paneRect.bottom - node.offsetHeight - 4))
    const left = clientX - parentRect.left
    const top = clientY - parentRect.top
    if (left !== menu.left || top !== menu.top) setMenu({ ...menu, left, top })
  }, [menu])

  useEffect(() => {
    if (exited) setMenu(null)
  }, [exited])

  // 点菜单外或按 Esc 关闭。
  useEffect(() => {
    if (menu === null) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && menuRef.current?.contains(target) === true) return
      setMenu(null)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  // 连接中也要渲染终端容器：attach 才会创建 xterm（惰性），若整个容器被
  // 占位文案替代，snapshot 会因终端不存在而被丢弃——phase 永远停在
  // connecting（点开新会话一直「正在启动 CLI」的死锁根源）。
  // 空态：实例没跑、人也没点过启动动作——不 spawn，等人在顶栏明确选择。
  if (!active) {
    return (
      <div className="znac-view-idle" role="status">
        <p>{idleHint}</p>
      </div>
    )
  }
  if (exited && session !== null) {
    return (
      <div className="znac-view-idle znac-view-exited" role="status" data-phase="exited">
        <p>{exitError !== '' ? `${errorLabel}: ${exitError}` : exitedLabel}</p>
        <button type="button" className="znac-view-restart" onClick={() => { void session.restart() }}>
          {restartLabel}
        </button>
      </div>
    )
  }
  if (session === null) return <p className="znac-view-empty">{launchingLabel}</p>

  return (
    <div ref={termRef} className="znac-view-term" data-phase={state?.phase ?? 'connecting'}>
      {state?.info?.backend !== undefined && (
        <span
          className="znac-view-backend"
          data-backend={state.info.backend}
          title={state.info.backendNote}
          aria-label={'Terminal backend: ' + state.info.backend}
        >
          {BACKEND_LABELS[state.info.backend] ?? state.info.backend}
        </span>
      )}
      <div ref={hostRef} className="znac-agent-term" aria-label={displayName} />
      {(state === undefined || state.phase === 'connecting') && (
        <div className="znac-view-switching" role="status">
          <span className="znac-view-spin" aria-hidden="true" />
          <span>{launchingLabel}</span>
        </div>
      )}
      {menu !== null && (
        <div
          ref={menuRef}
          className="znac-term-menu"
          role="menu"
          aria-label={t('term.menu')}
          style={{ left: menu.left, top: menu.top }}
          onContextMenu={(event) => { event.preventDefault() }}
        >
          <button
            type="button"
            role="menuitem"
            className="znac-term-menu-item"
            disabled={!menu.canCopy}
            onClick={() => { setMenu(null); void session.copySelection() }}
          >
            {t('term.copy')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="znac-term-menu-item"
            onClick={() => { setMenu(null); session.selectAll() }}
          >
            {t('term.selectAll')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="znac-term-menu-item"
            onClick={() => { setMenu(null); void session.pasteClipboard() }}
          >
            {t('term.paste')}
          </button>
        </div>
      )}
    </div>
  )
}
