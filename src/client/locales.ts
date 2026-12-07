/**
 * 客户端半边的文案字典。
 *
 * 约定：所有用户可见文字都在这里，组件通过注册项的 `locale` 选项拿到 `t`
 * 席位后读取，不在代码里写死。改语言只改这里，不需要重新注册插槽。
 * @module dsh-plugin-zn-agent-client/client/locales
 */

/** 本插件渲染时用到的全部 locale 键。 */
export type ZnAgentClientLocaleKey =
  // 侧栏
  | 'sidebar.label'
  // 配置卡片
  | 'card.title' | 'card.description' | 'card.loading' | 'card.unavailable'
  | 'card.readOnly' | 'card.saveFailed' | 'card.save' | 'card.saving'
  | 'card.reset' | 'card.overridden'
  | 'field.agents.label' | 'field.agents.hint' | 'field.agents.add' | 'field.agents.remove'
  | 'field.agents.unnamed'
  | 'field.agent.id' | 'field.agent.displayName' | 'field.agent.command' | 'field.agent.args'
  | 'field.agent.cliArgs'
  | 'field.agent.env' | 'field.agent.invalidEnv'
  | 'field.agent.secretId' | 'field.agent.envVarName'
  | 'field.defaultAgent.label' | 'field.defaultAgent.hint'
  | 'field.autoAllow.label' | 'field.autoAllow.hint'
  | 'field.logEvents.label' | 'field.logEvents.hint'
  | 'field.terminalBackend.label' | 'field.terminalBackend.hint'
  | 'field.terminalBackend.auto' | 'field.terminalBackend.rex' | 'field.terminalBackend.herdr' | 'field.terminalBackend.pty'
  | 'field.handoffLlm.label' | 'field.handoffLlm.hint'
  | 'field.handoffTail.label' | 'field.handoffTail.hint'
  | 'field.handoffLlmBaseUrl.label' | 'field.handoffLlmBaseUrl.hint'
  | 'field.handoffLlmModel.label' | 'field.handoffLlmModel.hint'
  | 'field.handoffLlmApiKeyEnv.label' | 'field.handoffLlmApiKeyEnv.hint'
  | 'field.handoffLlmPrompt.label' | 'field.handoffLlmPrompt.hint'
  | 'card.secAcpCli' | 'card.secWorkspace' | 'card.secView' | 'card.secWorkspaceHint'
  // agent picker 浮层
  | 'launcher.title' | 'launcher.close' | 'launcher.empty' | 'launcher.hint'
  | 'launcher.copy' | 'launcher.copied' | 'launcher.settings' | 'launcher.settingsHint'
  | 'launcher.terminal' | 'launcher.terminalOpening' | 'launcher.terminalOpened'
  | 'launcher.terminalNoSession' | 'launcher.terminalFailed'
  // 侧栏底栏按钮组
  | 'footer.launch' | 'footer.more'
  // 主会话区 CLI Agent 视图
  | 'view.label' | 'view.empty' | 'view.noService' | 'view.launching'
  | 'view.exited' | 'view.error' | 'view.restart'
  | 'view.sessions' | 'view.newSession' | 'view.history'
  | 'view.historyLoading' | 'view.historyFailed' | 'view.historyEmpty'
  | 'view.labelAttach' | 'view.labelNew' | 'view.labelResume' | 'view.labelContinue'
  | 'view.resumePasteHint' | 'view.resumeInvalid'
  | 'view.handoff' | 'view.handoffTitle' | 'view.handoffPreparing' | 'view.handoffFailed' | 'view.handoffRetry'
  | 'view.handoffLaunch' | 'view.handoffCancel' | 'view.handoffModeExtract' | 'view.handoffModeLlm'
  | 'view.handoffLlmFallback' | 'view.handoffRegenLlm' | 'view.handoffRegenExtract'
  | 'view.handoffConfirmLlm' | 'view.handoffUseExtract' | 'view.handoffConfirmLlmRun'
  | 'view.agentPicker'
  | 'view.idleHint' | 'view.sessionLabel' | 'view.currentSession' | 'view.workspace'
  | 'view.switchedTo' | 'view.newCreated'
  | 'view.externalOpen' | 'view.externalOpening' | 'view.externalOpened' | 'view.externalFailed'
  // 终端：链接 / 复制 / 选择
  | 'term.selectMode' | 'term.selectModeHint' | 'term.menu' | 'term.copy' | 'term.copied' | 'term.copyFailed'
  | 'term.selectAll' | 'term.paste' | 'term.pasteFailed' | 'term.linkBlocked' | 'term.linkOpenFailed'
  // 工作区看板
  | 'board.title' | 'board.menuOpen' | 'board.searchHint'
  | 'board.tabChat' | 'board.tabCli' | 'board.tabConfig' | 'board.tabAnalysis'
  | 'board.noWorkspaces' | 'board.noSessions' | 'board.cliLoading' | 'board.noCliSessions'
  | 'board.archive' | 'board.archived'
  | 'board.stRunning' | 'board.stWaiting' | 'board.stDone' | 'board.stIdle'
  | 'board.openFailed'
  | 'board.filterAll' | 'board.filterStatus' | 'board.sortLabel' | 'board.sortUpdated' | 'board.sortTitle'
  | 'board.sortAsc' | 'board.sortDesc' | 'board.agentSelect'
  | 'board.colSummary' | 'board.colUpdated'
  | 'board.detailHint' | 'board.detailFailed' | 'board.openChat'
  | 'board.copyResume' | 'board.copyOk' | 'board.copyFailed'
  | 'board.previewUnsupported' | 'board.previewEmpty' | 'board.roleUser' | 'board.roleAssistant'
  | 'board.previewFailed'
  | 'board.configMissing' | 'board.configSave' | 'board.configSaved' | 'board.configSaveFailed' | 'board.configLoadFailed'
  | 'board.configPreview'
  | 'board.configEdit'
  | 'board.mdCopy'
  | 'board.mdCopied'
  | 'board.mdFootnotes'
  | 'board.analysisWip'

/** 英文文案。 */
export const en: Record<ZnAgentClientLocaleKey, string> = {
  'sidebar.label': 'ACP agents',
  'card.title': 'ACP agent client',
  'card.description': 'Call local CLI agents (Claude Code, Qoder CLI, Codex, ...) over ACP from any DSH session.',
  'card.loading': 'Loading settings…',
  'card.unavailable': 'Settings are not served yet; configure agents via cordis.patch.yml for now.',
  'card.readOnly': 'Settings are read-only in this deployment; changes must go through cordis.patch.yml.',
  'card.saveFailed': 'Saving failed. Your draft is kept — try again.',
  'card.save': 'Save',
  'card.saving': 'Saving…',
  'card.reset': 'Reset',
  'card.overridden': 'overridden',
  'field.agents.label': 'Agents',
  'field.agents.hint': 'Each agent is one ACP-speaking CLI. The command must accept an ACP stdio mode (e.g. qodercli --acp).',
  'field.agents.add': '+ Add agent',
  'field.agents.remove': 'Remove',
  'field.agents.unnamed': 'unnamed',
  'field.agent.id': 'ID',
  'field.agent.displayName': 'Display name',
  'field.agent.command': 'Command',
  'field.agent.args': 'ACP args (space separated)',
  'field.agent.cliArgs': 'CLI args (e.g. --dangerously-skip-permissions)',
  'field.agent.env': 'Extra env (JSON)',
  'field.agent.invalidEnv': 'Extra env must be a valid JSON object.',
  'field.agent.secretId': 'Secret ID (optional)',
  'field.agent.envVarName': 'Env var name (optional)',
  'field.defaultAgent.label': 'Default agent ID',
  'field.defaultAgent.hint': 'Used when no agentId is given (call_acp_agent, /znacp, subagent provider).',
  'field.autoAllow.label': 'Auto-allow permissions',
  'field.autoAllow.hint': 'Automatically approve the agent\u2019s tool-permission requests.',
  'field.logEvents.label': 'Diagnostic logging',
  'field.logEvents.hint': 'Log process lifecycle and stderr summaries to the host console.',
  'field.terminalBackend.label': 'Terminal backend',
  'field.terminalBackend.hint': 'Applies to CLI agent terminals opened after saving; terminals that are already open keep their current backend. Auto tries Rex, then herdr, then falls back to the built-in PTY.',
  'field.terminalBackend.auto': 'Auto (Rex → herdr → built-in PTY)',
  'field.terminalBackend.rex': 'Rex',
  'field.terminalBackend.herdr': 'herdr',
  'field.terminalBackend.pty': 'Built-in PTY (native)',
  'field.handoffLlm.label': 'Handoff uses local LLM',
  'field.handoffLlm.hint': 'Handoff DSH summarizes the session via the local LLM gateway before preview; falls back to the extractive template on failure.',
  'field.handoffTail.label': 'Handoff closing note',
  'field.handoffTail.hint': 'Closing paragraph of the handoff document. Prefilled with the built-in default.',
  'field.handoffLlmBaseUrl.label': 'LLM gateway base URL',
  'field.handoffLlmBaseUrl.hint': 'OpenAI-compatible /v1 endpoint. Prefilled with the built-in default.',
  'field.handoffLlmModel.label': 'LLM model id',
  'field.handoffLlmModel.hint': 'Model name passed to the gateway. Prefilled with the built-in default.',
  'field.handoffLlmApiKeyEnv.label': 'LLM key env var',
  'field.handoffLlmApiKeyEnv.hint': 'Environment variable holding the gateway API key. Prefilled with the built-in default.',
  'field.handoffLlmPrompt.label': 'LLM summary prompt',
  'field.handoffLlmPrompt.hint': 'System prompt for the summarization call. Prefilled with the built-in default.',
  'card.secAcpCli': 'ACP + CLI agents',
  'card.secWorkspace': 'Workspace project settings',
  'card.secView': 'CLI agent view',
  'card.secWorkspaceHint': 'Workspace-level project notes (AGENTS.md) are viewed and edited per workspace in the CLIAgent board’s Workspace setup tab.',
  'launcher.title': 'ACP agents',
  'launcher.close': 'Close',
  'launcher.empty': 'No ACP agents configured yet. Add one in Settings → Plugins → this bundle.',
  'launcher.hint': 'Paste a snippet into any DSH session. Calls auto-continue the agent\'s latest session; prefix with new for a fresh one (/znacp new qoder hi). Run /znacp sessions to browse history.',
  'launcher.copy': 'Copy /znacp snippet',
  'launcher.settings': 'Plugin settings',
  'launcher.settingsHint': 'Settings entry not found — use the app Settings → Plugins page and pick ACP Agent Client.',
  'launcher.copied': 'Copied',
  'launcher.terminal': 'Terminal',
  'launcher.terminalOpening': 'Opening terminal…',
  'launcher.terminalOpened': 'Opened in the terminal tab on the right.',
  'launcher.terminalNoSession': 'Open a session first — the terminal runs in that project.',
  'launcher.terminalFailed': 'Could not open the terminal.',
  'footer.launch': 'Launch',
  'footer.more': 'All agents',
  'view.label': 'CLI Agent',
  'view.empty': 'No ACP agents configured yet. Add one in Settings → Plugins → this bundle.',
  'view.noService': 'This deployment has no embedded-terminal service; use the /znacp command instead.',
  'view.launching': 'Starting the CLI…',
  'view.idleHint': 'No instance running. Pick ＋New session or a History entry above to open one.',
  'view.exited': 'Session ended.',
  'view.error': 'Error',
  'view.restart': 'Restart',
  'view.sessions': 'Session controls',
  'view.newSession': '＋ New session',
  'view.history': 'History',
  'view.historyLoading': 'Loading sessions…',
  'view.historyFailed': 'Failed to list sessions',
  'view.historyEmpty': 'No sessions in this workspace yet',
  'view.labelAttach': 'Attached session',
  'view.labelNew': 'New session',
  'view.labelResume': 'Resumed',
  'view.labelContinue': 'Continued',
  'view.resumePasteHint': 'Paste a resume command and press Enter',
  'view.resumeInvalid': 'No session id found in that command',
  'view.handoff': 'Handoff DSH',
  'view.handoffTitle': 'Handoff DSH preview',
  'view.handoffPreparing': 'Preparing the handoff document from this session…',
  'view.handoffFailed': 'Failed to prepare the handoff document.',
  'view.handoffRetry': 'Retry',
  'view.handoffLaunch': 'Start CLI with handoff',
  'view.handoffCancel': 'Close',
  'view.handoffConfirmLlm': 'LLM summarization calls the local model gateway: it costs tokens and is slower than the extractive template. Continue?',
  'view.handoffUseExtract': 'Use extractive instead',
  'view.handoffConfirmLlmRun': 'Confirm LLM',
  'view.handoffModeExtract': 'Extractive',
  'view.handoffModeLlm': 'LLM summary',
  'view.handoffLlmFallback': 'LLM failed, extractive fallback',
  'view.handoffRegenLlm': 'Summarize with LLM',
  'view.handoffRegenExtract': 'Regenerate extractive',
  'view.agentPicker': '选择 CLI agent',
  'view.sessionLabel': '会话',
  'view.currentSession': '当前会话',
  'view.workspace': '工作区',
  'view.switchedTo': '已切换到 ',
  'view.newCreated': '新会话已创建',
  'view.externalOpen': 'Open in external terminal',
  'view.externalOpening': 'Opening…',
  'view.externalOpened': 'Opened',
  'view.externalFailed': 'Open failed',
  'board.title': 'CLIAgents',
  'board.menuOpen': 'CLI Agent board',
  'board.searchHint': 'Search sessions',
  'board.tabChat': 'DSH sessions',
  'board.tabCli': 'CLI sessions',
  'board.tabConfig': 'Workspace setup',
  'board.tabAnalysis': 'Analytics',
  'board.noWorkspaces': 'No workspaces yet',
  'board.noSessions': 'No sessions in this workspace',
  'board.cliLoading': 'Loading…',
  'board.noCliSessions': 'No CLI sessions in this workspace',
  'board.archive': 'Archive',
  'board.filterAll': 'All statuses',
  'board.filterStatus': 'Filter by status',
  'board.sortLabel': 'Sort',
  'board.sortUpdated': 'Recently updated',
  'board.sortTitle': 'By title',
  'board.sortAsc': 'Oldest first',
  'board.sortDesc': 'Newest first',
  'board.agentSelect': 'Choose an agent',
  'board.colSummary': 'Session',
  'board.colUpdated': 'Updated',
  'board.detailHint': 'Pick a session to preview',
  'board.detailFailed': 'Failed to load the session',
  'board.openChat': 'Open',
  'board.copyResume': 'Copy resume command',
  'board.copyOk': 'Resume command copied',
  'board.copyFailed': 'Copy failed',
  'board.previewUnsupported': 'Preview is not supported for this agent yet',
  'board.previewEmpty': 'No messages to show',
  'board.previewFailed': 'Preview is unavailable in this host version',
  'board.roleUser': 'User',
  'board.roleAssistant': 'Assistant',
  'board.configMissing': 'No AGENTS.md in this workspace yet; saving will create it',
  'board.configSave': 'Save',
  'board.configSaved': 'AGENTS.md saved',
  'board.configSaveFailed': 'Failed to save AGENTS.md',
  'board.configLoadFailed': 'Failed to load AGENTS.md', 'board.configPreview': 'Preview', 'board.configEdit': 'Edit', 'board.mdCopy': 'Copy', 'board.mdCopied': 'Copied', 'board.mdFootnotes': 'Footnotes',
  'board.analysisWip': 'Under construction — reserved for workspace analytics',
  'board.archived': 'Archived',
  'board.stRunning': 'Running',
  'board.stWaiting': 'Waiting for you',
  'board.stDone': 'Completed',
  'board.stIdle': 'Idle',
  'board.openFailed': 'Failed to open the session',
  'term.selectMode': 'Drag to select',
  'term.selectModeHint': 'When on, dragging selects text even if the program captures the mouse. When off, hold ⌥ (macOS) or Shift while dragging.',
  'term.menu': 'Terminal menu',
  'term.copy': 'Copy',
  'term.copied': 'Copied to clipboard',
  'term.copyFailed': 'Copy failed',
  'term.selectAll': 'Select all',
  'term.paste': 'Paste',
  'term.pasteFailed': 'The browser did not allow reading the clipboard — paste with ⌘V or Ctrl+Shift+V instead',
  'term.linkBlocked': 'Only http and https links can be opened',
  'term.linkOpenFailed': 'The browser blocked the new tab',
}

/** 中文文案。 */
export const zh: Record<ZnAgentClientLocaleKey, string> = {
  'sidebar.label': 'ACP 智能体',
  'card.title': 'ACP 智能体客户端',
  'card.description': '在任意 DSH 会话里通过 ACP 调用本机 CLI agent(Claude Code、Qoder CLI、Codex 等)。',
  'card.loading': '设置读取中…',
  'card.unavailable': '设置命名空间尚未生效;暂时请通过 cordis.patch.yml 配置 agent。',
  'card.readOnly': '当前部署下设置只读;修改需走 cordis.patch.yml。',
  'card.saveFailed': '保存失败。草稿已保留,可重试。',
  'card.save': '保存',
  'card.saving': '保存中…',
  'card.reset': '还原',
  'card.overridden': '已覆盖',
  'field.agents.label': 'Agent 清单',
  'field.agents.hint': '每个 agent 是一个支持 ACP 的 CLI,命令需带 ACP stdio 模式(如 qodercli --acp)。',
  'field.agents.add': '+ 添加 agent',
  'field.agents.remove': '删除',
  'field.agents.unnamed': '未命名',
  'field.agent.id': 'ID',
  'field.agent.displayName': '显示名',
  'field.agent.command': '命令',
  'field.agent.args': 'ACP 参数(空格分隔)',
  'field.agent.cliArgs': 'CLI 参数(如 --dangerously-skip-permissions)',
  'field.agent.env': '额外环境变量(JSON)',
  'field.agent.invalidEnv': '额外环境变量必须是合法的 JSON 对象。',
  'field.agent.secretId': 'Secret ID(可选)',
  'field.agent.envVarName': '环境变量名(可选)',
  'field.defaultAgent.label': '默认 agent ID',
  'field.defaultAgent.hint': '未指定 agentId 时使用(call_acp_agent、/znacp、子代理提供方)。',
  'field.autoAllow.label': '自动允许权限请求',
  'field.autoAllow.hint': '自动批准 agent 的工具权限请求,不再逐条确认。',
  'field.logEvents.label': '诊断日志',
  'field.logEvents.hint': '把进程生命周期与 stderr 摘要输出到宿主控制台。',
  'field.terminalBackend.label': '终端后端',
  'field.terminalBackend.hint': '保存后对之后新开的 CLI Agent 终端生效,已打开的终端不变。自动:先试 Rex,再试 herdr,都不可用回落内置 PTY。',
  'field.terminalBackend.auto': '自动（Rex → herdr → 内置 PTY）',
  'field.terminalBackend.rex': 'Rex',
  'field.terminalBackend.herdr': 'herdr',
  'field.terminalBackend.pty': '内置 PTY（原生）',
  'field.handoffLlm.label': 'Handoff 用本地大模型摘要',
  'field.handoffLlm.hint': '开启后 Handoff DSH 先经本地 LLM 网关压缩对话再预览；失败自动回落提取式模板。',
  'field.handoffTail.label': '交接文档接手说明',
  'field.handoffTail.hint': '交接文档末尾的接手说明段落；已预填内置缺省文案，可按需修改。',
  'field.handoffLlmBaseUrl.label': 'LLM 网关地址',
  'field.handoffLlmBaseUrl.hint': 'OpenAI 兼容的 /v1 地址；已预填内置缺省值，可按需修改。',
  'field.handoffLlmModel.label': 'LLM 模型 id',
  'field.handoffLlmModel.hint': '传给网关的模型名；已预填内置缺省值，可按需修改。',
  'field.handoffLlmApiKeyEnv.label': 'LLM key 环境变量名',
  'field.handoffLlmApiKeyEnv.hint': '存放网关 API key 的环境变量名；已预填内置缺省值，可按需修改。',
  'field.handoffLlmPrompt.label': 'LLM 摘要提示词',
  'field.handoffLlmPrompt.hint': '摘要调用的系统提示词；已预填内置缺省提示词，可按需修改。',
  'card.secAcpCli': 'ACP + CLI 配置',
  'card.secWorkspace': '工作区项目配置',
  'card.secView': 'CLI Agent 视图',
  'card.secWorkspaceHint': '工作区级的项目说明（AGENTS.md）在 CLIAgent 看板的「工作区配置」页签中按工作区查看与编辑。',
  'launcher.title': 'ACP 智能体',
  'launcher.close': '关闭',
  'launcher.empty': '还没有配置 ACP agent。到 设置 → 插件 → 本插件 添加。',
  'launcher.hint': '把片段粘到任意 DSH 会话即可。对话会自动延续该 agent 最近的会话;想开新会话加 new 前缀(/znacp new qoder 你好)。输入 /znacp sessions 可查历史会话。',
  'launcher.copy': '复制 /znacp 片段',
  'launcher.settings': '插件设置',
  'launcher.settingsHint': '未找到设置入口，请在应用的「设置 → 插件」页里选择「ACP 智能体」。',
  'launcher.copied': '已复制',
  'launcher.terminal': '终端',
  'launcher.terminalOpening': '正在打开终端…',
  'launcher.terminalOpened': '已在右侧终端页签打开。',
  'launcher.terminalNoSession': '请先打开一个会话——终端会跑在当前项目目录。',
  'launcher.terminalFailed': '终端打开失败。',
  'footer.launch': '启动',
  'footer.more': '全部 agent',
  'view.label': 'CLI Agent',
  'view.empty': '还没有配置 ACP agent。到 设置 → 插件 → 本插件 添加。',
  'view.noService': '当前部署没有内嵌终端服务；请改用 /znacp 命令。',
  'view.launching': '正在启动 CLI…',
  'view.idleHint': '当前没有运行中的实例。用上方「＋新会话」或「历史」选择要打开的会话。',
  'view.exited': '会话已结束。',
  'view.error': '错误',
  'view.restart': '重启',
  'view.sessions': '会话控件',
  'view.newSession': '＋ 新会话',
  'view.history': '历史',
  'view.historyLoading': '正在加载会话…',
  'view.historyFailed': '会话列表加载失败',
  'view.historyEmpty': '当前工作区还没有会话',
  'view.labelAttach': '已接入会话',
  'view.labelNew': '新会话',
  'view.labelResume': '已还原',
  'view.labelContinue': '已继续',
  'view.resumePasteHint': '粘贴恢复命令，回车执行',
  'view.resumeInvalid': '没认出恢复命令里的会话 id',
  'view.handoff': 'Handoff DSH',
  'view.handoffTitle': 'Handoff DSH 预览',
  'view.handoffPreparing': '正在读取会话上下文，生成交接文档…',
  'view.handoffFailed': '交接文档生成失败。',
  'view.handoffRetry': '重试',
  'view.handoffLaunch': '带交接文档启动 CLI',
  'view.handoffCancel': '关闭',
  'view.handoffConfirmLlm': 'LLM 摘要会调用本地模型网关：消耗费用且比提取式更慢。确认继续？',
  'view.handoffUseExtract': '改用提取式',
  'view.handoffConfirmLlmRun': '确认使用 LLM',
  'view.handoffModeExtract': '提取式',
  'view.handoffModeLlm': 'LLM 摘要',
  'view.handoffLlmFallback': 'LLM 失败，已回落提取式',
  'view.handoffRegenLlm': '用 LLM 重新摘要',
  'view.handoffRegenExtract': '重新生成提取式',
  'view.externalOpen': '在外部终端打开',
  'view.agentPicker': '选择 CLI agent',
  'view.sessionLabel': '会话',
  'view.currentSession': '当前会话',
  'view.workspace': '工作区',
  'view.switchedTo': '已切换到 ',
  'view.newCreated': '新会话已创建',
  'view.externalOpening': '正在打开…',
  'view.externalOpened': '已打开',
  'view.externalFailed': '打开失败',
  'board.title': 'CLIAgents',
  'board.menuOpen': 'CLI Agent看板',
  'board.searchHint': '搜索会话',
  'board.tabChat': 'DSH 会话',
  'board.tabCli': 'CLI 会话',
  'board.tabConfig': '工作区配置',
  'board.tabAnalysis': '工作区分析',
  'board.noWorkspaces': '暂无工作区',
  'board.noSessions': '该工作区还没有会话',
  'board.cliLoading': '加载中…',
  'board.noCliSessions': '该工作区还没有 CLI 会话',
  'board.archive': '归档',
  'board.filterAll': '全部状态',
  'board.filterStatus': '按状态筛选',
  'board.sortLabel': '排序',
  'board.sortUpdated': '最近更新',
  'board.sortTitle': '按标题',
  'board.sortAsc': '最早优先',
  'board.sortDesc': '最新优先',
  'board.agentSelect': '选择 agent',
  'board.colSummary': '会话',
  'board.colUpdated': '更新时间',
  'board.detailHint': '选择一个会话查看内容',
  'board.detailFailed': '会话内容加载失败',
  'board.openChat': '打开',
  'board.copyResume': '复制恢复命令',
  'board.copyOk': '恢复命令已复制',
  'board.copyFailed': '复制失败',
  'board.previewUnsupported': '该 agent 的会话暂不支持内容预览',
  'board.previewEmpty': '没有可显示的消息',
  'board.previewFailed': '当前宿主版本暂不支持会话预览',
  'board.roleUser': '用户',
  'board.roleAssistant': '助手',
  'board.configMissing': '工作区还没有 AGENTS.md，保存后将创建',
  'board.configSave': '保存',
  'board.configSaved': 'AGENTS.md 已保存',
  'board.configSaveFailed': 'AGENTS.md 保存失败',
  'board.configLoadFailed': 'AGENTS.md 读取失败', 'board.configPreview': '预览', 'board.configEdit': '编辑', 'board.mdCopy': '复制', 'board.mdCopied': '已复制', 'board.mdFootnotes': '脚注',
  'board.analysisWip': '建设中——这个页签留给工作区分析',
  'board.archived': '已归档',
  'board.stRunning': '运行中',
  'board.stWaiting': '等待你',
  'board.stDone': '已完成',
  'board.stIdle': '空闲',
  'board.openFailed': '打开会话失败',
  'term.selectMode': '拖拽选择',
  'term.selectModeHint': '开启后，即使程序接管了鼠标，拖拽也用于选中文字；关闭后请按住 ⌥（macOS）或 Shift 拖拽选择。',
  'term.menu': '终端菜单',
  'term.copy': '复制',
  'term.copied': '已复制到剪贴板',
  'term.copyFailed': '复制失败',
  'term.selectAll': '全选',
  'term.paste': '粘贴',
  'term.pasteFailed': '浏览器不允许读取剪贴板，请改用 ⌘V 或 Ctrl+Shift+V',
  'term.linkBlocked': '只允许打开 http/https 链接',
  'term.linkOpenFailed': '浏览器拦截了新标签页',
}
