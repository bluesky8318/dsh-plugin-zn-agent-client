/**
 * 终端后端的取值与归一规则。宿主半边（每次打开终端时现读设置）与客户端半边
 * （设置页下拉）共用这一份，两边不会各说各话。纯逻辑、零依赖，Node 与浏览器都能加载。
 * @module dsh-plugin-zn-agent-client/shared/terminal-backend
 */

/** 终端后端的全部可选值（设置页下拉与 ZN_AGENT_TERMINAL_BACKEND 共用同一套取值）。 */
export const TERMINAL_BACKEND_CHOICES = ['auto', 'rex', 'herdr', 'pty'] as const
export type TerminalBackendChoice = (typeof TERMINAL_BACKEND_CHOICES)[number]
export const DEFAULT_TERMINAL_BACKEND: TerminalBackendChoice = 'auto'

/** 归一时 trim + 小写后是否为合法取值。 */
function isBackendChoice(value: string): value is TerminalBackendChoice {
  return (TERMINAL_BACKEND_CHOICES as readonly string[]).includes(value)
}

/**
 * 把一处原始取值（设置页 / 环境变量）归一成合法的后端选择：去空白、转小写；
 * 空即 auto；未知取值不能挡住终端——经 warn 报告后按 auto 处理（不用 schema 硬校验，
 * 否则手改坏的一个值会让整个插件配置判非法、插件起不来）。
 * @param raw - 原始取值。
 * @param label - 报告未知取值时用的来源名。
 * @param warn - 报告出口（通常是诊断日志）。
 * @returns 归一后的选择。
 */
function normalizeBackendChoice(raw: string | undefined, label: string, warn: (message: string) => void): TerminalBackendChoice {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === '') return DEFAULT_TERMINAL_BACKEND
  if (isBackendChoice(value)) return value
  warn(`忽略未知的 ${label}=${value}（可用：auto / rex / herdr / pty）`)
  return DEFAULT_TERMINAL_BACKEND
}

/**
 * 解析本次打开终端该用哪个后端。
 *
 * 优先级：设置页显式选择（非 auto）> 环境变量 ZN_AGENT_TERMINAL_BACKEND > auto。
 * 设置页是用户看得见的那一项，所以它优先；环境变量留作无人值守/测试场景的后备，
 * 只有设置页停在 auto 时才起作用。
 *
 * @param setting - 设置页「终端后端」的当前值。
 * @param env - 环境变量 ZN_AGENT_TERMINAL_BACKEND 的值。
 * @param warn - 遇到未知取值时的报告出口（通常是诊断日志）。
 * @returns 归一后的选择。
 */
export function resolveTerminalBackendChoice(
  setting: string | undefined,
  env: string | undefined,
  warn: (message: string) => void = () => {},
): TerminalBackendChoice {
  const chosen = normalizeBackendChoice(setting, '终端后端设置', warn)
  return chosen === 'auto' ? normalizeBackendChoice(env, 'ZN_AGENT_TERMINAL_BACKEND', warn) : chosen
}

/**
 * 把设置页读到的已接受值归一成下拉当前项。读操作不报告：非字符串、空白或
 * 未知取值一律按 auto 展示（宿主打开终端时会对同一个值给出提示）。
 * @param value - 已接受值里的 terminalBackend。
 * @returns 下拉当前项。
 */
export function readTerminalBackendChoice(value: unknown): TerminalBackendChoice {
  return normalizeBackendChoice(typeof value === 'string' ? value : undefined, '终端后端设置', () => {})
}
