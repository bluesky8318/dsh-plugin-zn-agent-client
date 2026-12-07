/**
 * 终端里的链接：纯文本 URL 的识别、校验与打开。
 *
 * 识别逻辑（窗口行展开、字符串下标回映射缓冲位置）取自 @xterm/addon-web-links
 * （MIT，Copyright (c) 2019 The xterm.js authors），内联在这里是因为客户端半边要
 * 把依赖全部打进单文件，而当前 pnpm 装不了新依赖；行为与官方 addon 保持一致。
 * @module dsh-plugin-zn-agent-client/client/term-links
 */

import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm'

/**
 * 纯文本 URL 的匹配式（取自官方 addon 的 strictUrlRegex）：以 http(s):// 开头，
 * 遇到空白或引号截断，结尾不收标点与括号（括号常被用来包住 URL）。
 */
const STRICT_URL_PATTERN = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/

/** 一处命中的纯文本 URL。 */
export interface WebUrlMatch {
  /** 在被扫描字符串里的起始下标（含）。 */
  readonly start: number
  /** 在被扫描字符串里的结束下标（不含）。 */
  readonly end: number
  /** 命中的 URL 原文。 */
  readonly url: string
}

/** 打开链接的结果。 */
export type LinkOpenResult = 'opened' | 'unsafe' | 'blocked'

/**
 * 只放行 http/https（与 xterm 内核对 OSC 8 超链接的默认口径一致）。
 * @param value 待校验的地址。
 * @returns 是否是可以安全打开的网页地址。
 */
export function isSafeWebUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 在一段文字里找出所有纯文本 URL（纯函数，便于单测）。
 * @param text 待扫描的文字。
 * @returns 命中的 URL 列表（按下标升序）。
 */
export function findWebUrls(text: string): WebUrlMatch[] {
  const pattern = new RegExp(STRICT_URL_PATTERN.source, 'g')
  const matches: WebUrlMatch[] = []
  let match = pattern.exec(text)
  while (match !== null) {
    if (isSafeWebUrl(match[0])) {
      matches.push({ start: match.index, end: match.index + match[0].length, url: match[0] })
    }
    match = pattern.exec(text)
  }
  return matches
}

/**
 * 在新标签页打开一个网页地址。
 * @param value 待打开的地址。
 * @returns opened 已打开；unsafe 不是 http/https；blocked 被浏览器拦截。
 */
export function openWebUrl(value: string): LinkOpenResult {
  if (!isSafeWebUrl(value)) return 'unsafe'
  const opened = window.open(value, '_blank')
  if (opened === null) return 'blocked'
  try {
    opened.opener = null
  } catch {
    // 个别宿主（Electron）在跨域窗口上会抛错；忽略即可。
  }
  return 'opened'
}

/** 链接交互回调：由会话对象接上复制/提示/toast。 */
export interface WebUrlHandlers {
  /** 点击链接（地址已通过 http/https 校验）。 */
  activate(text: string): void
  /** 鼠标悬停在链接上。 */
  hover(event: MouseEvent, text: string): void
  /** 鼠标离开链接。 */
  leave(): void
}

/** 把纯文本 URL 交给 xterm 的链接层（悬停下划线、单击激活）。 */
export class WebUrlLinkProvider implements ILinkProvider {
  constructor(
    private readonly terminal: Terminal,
    private readonly handlers: WebUrlHandlers,
  ) {}

  provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
    const [lines, startLineIndex] = windowedLineStrings(bufferLineNumber - 1, this.terminal)
    const text = lines.join('')
    const links: ILink[] = []
    for (const hit of findWebUrls(text)) {
      // 把字符串下标映射回缓冲位置（0 基、右开）。
      const [startY, startX] = mapStringIndex(this.terminal, startLineIndex, 0, hit.start)
      const [endY, endX] = mapStringIndex(this.terminal, startY, startX, hit.url.length)
      if (startY === -1 || startX === -1 || endY === -1 || endX === -1) continue
      links.push({
        // range 是 1 基、右闭：start 全部 +1，end 的 x 不加。
        range: { start: { x: startX + 1, y: startY + 1 }, end: { x: endX, y: endY + 1 } },
        text: hit.url,
        activate: () => { this.handlers.activate(hit.url) },
        hover: (event) => { this.handlers.hover(event, hit.url) },
        leave: () => { this.handlers.leave() },
      })
    }
    callback(links.length > 0 ? links : undefined)
  }
}

/**
 * 取某一行所在的「窗口行」：把上下折行拼起来，让跨行的 URL 也能被认出。
 * 向上/向下扩展在遇到空白或累计长度超过 2048 时停下。
 * @param lineIndex 缓冲行号（0 基）。
 * @param terminal 终端实例。
 * @returns 各行文字与窗口顶部的行号。
 */
function windowedLineStrings(lineIndex: number, terminal: Terminal): [string[], number] {
  let line: IBufferLine | undefined
  let topIdx = lineIndex
  let bottomIdx = lineIndex
  let length = 0
  let content = ''
  const lines: string[] = []

  if ((line = terminal.buffer.active.getLine(lineIndex))) {
    const currentContent = line.translateToString(true)

    // 向上扩展
    if (line.isWrapped && currentContent[0] !== ' ') {
      length = 0
      while ((line = terminal.buffer.active.getLine(--topIdx)) && length < 2048) {
        content = line.translateToString(true)
        length += content.length
        lines.push(content)
        if (!line.isWrapped || content.indexOf(' ') !== -1) break
      }
      lines.reverse()
    }

    lines.push(currentContent)

    // 向下扩展
    length = 0
    while ((line = terminal.buffer.active.getLine(++bottomIdx)) && line.isWrapped && length < 2048) {
      content = line.translateToString(true)
      length += content.length
      lines.push(content)
      if (content.indexOf(' ') !== -1) break
    }
  }
  return [lines, topIdx]
}

/**
 * 把字符串下标映射回缓冲位置（0 基）。
 *
 * 窗口行用 trimRight 取过文字，宽字符提前折行时字符串下标会与缓冲错位，
 * 这里按单元格逐个走并做一次修正。
 * @param terminal 终端实例。
 * @param lineIndex 起始行号。
 * @param rowIndex 起始列号。
 * @param stringIndex 要走的字符串长度。
 * @returns [行号, 列号]；行不存在时返回 [-1, -1]。
 */
function mapStringIndex(terminal: Terminal, lineIndex: number, rowIndex: number, stringIndex: number): [number, number] {
  const buf = terminal.buffer.active
  const cell = buf.getNullCell()
  let start = rowIndex
  while (stringIndex) {
    const line = buf.getLine(lineIndex)
    if (!line) return [-1, -1]
    for (let i = start; i < line.length; ++i) {
      line.getCell(i, cell)
      const chars = cell.getChars()
      const width = cell.getWidth()
      if (width) {
        stringIndex -= chars.length || 1

        // 宽字符提前折行的修正：只可能发生在最后一格，且下一行首格是宽字符。
        if (i === line.length - 1 && chars === '') {
          const next = buf.getLine(lineIndex + 1)
          if (next && next.isWrapped) {
            next.getCell(0, cell)
            if (cell.getWidth() === 2) stringIndex += 1
          }
        }
      }
      if (stringIndex < 0) return [lineIndex, i]
    }
    lineIndex++
    start = 0
  }
  return [lineIndex, start]
}
