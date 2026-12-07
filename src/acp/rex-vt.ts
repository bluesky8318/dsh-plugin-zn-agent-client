/**
 * Rex `format vt` 快照 → xterm 增量补丁。
 *
 * Rex 没有终端字节流（`rex block stream` 未实现），能拿到的只有某一时刻
 * 「回滚 + 屏幕」的完整 vt 重绘文本。桥接进程轮询它；每次都整屏重放虽然
 * 正确，但一帧几十到几百 KB。这里把前后两份快照按行对比，只重放滚动的行数
 * 和内容变了的屏幕行。
 *
 * 快照的形状（实测 rex 1.0.1）：
 *   [头部模式序列] 行 CRLF 行 CRLF … 最后一行 + 尾巴
 * - 行数 = 回滚行数 + 屏幕行数；空行是空串，每行自带开头重置，互不依赖。
 * - 尾巴从最后一个屏幕行里的第一个光标定位序列（ESC[r;cH）开始：光标、
 *   光标处样式、字符集、滚动区域、光标处超链接。
 * - 头部的模式序列（括号粘贴、鼠标、应用光标键、备用屏、光标可见……）原样转发：
 *   客户端也是 xterm，应用开了什么模式它就得跟着开，和 PTY / herdr 后端一致。
 *   zsh 的提示符默认就开着括号粘贴，不转发的话多行粘贴会被当成一条条命令提交。
 * - 备用屏（vim/less）只含屏幕行。
 * - 模式变化走增量：只发差出来的那几条设置 / 复位序列，再接行补丁。zsh 每执行一条
 *   命令都会关一次括号粘贴、回到提示符再打开，模式翻得太频繁，整屏重放代价太高。
 *   只有备用屏切换（它自己会换屏幕、挪光标）才必须整屏重放。
 *
 * 纯函数、无 IO，可单独测试。
 * @module dsh-plugin-zn-agent-client/acp/rex-vt
 */

const ESC = '\u001b'
const CRLF = '\r\n'
/** 进入备用屏的三种写法；没有桥接给的头部时用它兜底。 */
const ALT_SCREEN = ESC + '[?1049h'
const ALT_SCREEN_ON = /\u001b\[\?(?:1049|1047|47)h/
/** 切换屏幕缓冲的序列（含保存 / 恢复光标的 1048）：不能用增量表达。 */
const SCREEN_SWITCH = /\u001b\[\?(?:1049|1048|1047|47)[hl]/
/** 132 列模式：xterm 收到会改列数，而镜像的列数只听几何事件，所以不转发。 */
const DECCOLM = /\u001b\[\?3[hl]/g
/** 模式序列（SM / RM / DECSET / DECRST），一条可以带多个参数。 */
const MODE_SET = /\u001b\[[0-9;?]*[hl]/g
const RESET = ESC + '[0m'
const ERASE_LINE = ESC + '[0K'
/** 光标可见性：头部模式序列里看到 ESC[?25l 就跟着隐藏。 */
const CURSOR_HIDE = ESC + '[?25l'
const CURSOR_SHOW = ESC + '[?25h'
/** 每个重写的行都以此开头：不复用上一行残留的样式、字符集和超链接。 */
const ROW_RESET = ESC + '[0m' + ESC + '(B' + ESC + ']8;;' + ESC + '\\'

export const VT_LIMITS = {
  /** 整屏重放最多带回的行数：镜像 scrollback 上限 + 一屏 + 余量。 */
  keepLines: 2300,
  /** 两次快照之间滚动超过这个行数就整屏重放（中间的行本来就不在快照里）。 */
  maxScrollLines: 800,
  /** 锚点搜索半径（行）：回滚到顶后被丢弃的行数、桥接按字节截断带来的偏移都在这个范围内。 */
  alignSearch: 600,
  /** 锚点上下各比较多少行来给候选位置打分。 */
  alignWindow: 48,
} as const

export interface VtSnapshot {
  /** 回滚行 + 屏幕行（屏幕是最后 rows 行），每行是一段自包含的「转义序列 + 文本」。 */
  lines: string[]
  /** 最后一个屏幕行里从光标定位序列起的部分。 */
  tail: string
  cols: number
  rows: number
  /** 备用屏。 */
  alt: boolean
  /** 回滚太长时快照被截掉过开头（按字节），行号不再从回滚顶部起算。 */
  trimmed: boolean
  /** 源终端此刻是否显示光标（TUI 常隐藏它）。 */
  cursorVisible: boolean
  /**
   * 源终端此刻与默认值不同的模式序列，原样来自快照头部。它决定镜像的括号粘贴、
   * 鼠标上报、应用光标键、备用屏和光标可见性；alt / cursorVisible 都从它读出。
   */
  modes: string
}

export interface VtPatch {
  kind: 'full' | 'delta'
  /** 可直接写给 xterm 的字节。 */
  data: string
  /** 本次重写的屏幕行数。 */
  changedRows: number
  /** 本次向下滚动的行数。 */
  scrolled: number
}

/** 转义序列：CSI、OSC（BEL 或 ESC \ 结束）、两字节序列。 */
const SEQUENCE = /\u001b\[[0-9;?<>=]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[()*+#%][@-~]|\u001b[^\u001b]/g
/** 带背景色的 SGR（40–47、100–107、48;…）。用来区分「空行」和「铺了背景色的行」。 */
const BACKGROUND = /\u001b\[[0-9;]*(?:4[0-7]|10[0-7])m|\u001b\[48;/
const CURSOR_POSITION = /^\u001b\[[0-9;]*H$/
const MODE_SEQUENCE = /^\u001b\[[0-9;<>=?]*[hlu]$|^\u001b\[[0-9;]*g$|^\u001bH$|^\u001b[()*+#%][@-~]$/

/** 跳过 text 在 i 处的一个转义序列，返回结束位置；不是序列则原样返回 i。 */
function skipSequence(text: string, i: number): number {
  if (text.charCodeAt(i) !== 0x1b) return i
  const kind = text.charCodeAt(i + 1)
  if (kind === 0x5b) {
    let j = i + 2
    while (j < text.length) {
      const code = text.charCodeAt(j)
      if (code >= 0x40 && code <= 0x7e) return j + 1
      j += 1
    }
    return text.length
  }
  if (kind === 0x5d) {
    const bel = text.indexOf('\u0007', i + 2)
    const esc = text.indexOf(ESC, i + 2)
    if (bel >= 0 && (esc < 0 || bel < esc)) return bel + 1
    return esc >= 0 ? esc + 2 : text.length
  }
  return i + 2
}

/**
 * 剥掉快照开头的模式序列。制表位、字符集这类也算头部，但不转发；转发的只有
 * 模式设置 / 复位序列。
 */
function splitHead(segment: string): { modes: string; rest: string } {
  let i = 0
  let modes = ''
  while (i < segment.length) {
    const end = skipSequence(segment, i)
    const sequence = segment.slice(i, end)
    if (end <= i || !MODE_SEQUENCE.test(sequence)) break
    if (/^\u001b\[[0-9;?]*[hl]$/.test(sequence)) modes += sequence
    i = end
  }
  return { modes, rest: segment.slice(i) }
}

/**
 * 让镜像离开这些模式的序列：逐条把结尾的 h / l 对调。整屏重放时先发它，再复位，
 * 最后发新快照的模式——这样不依赖 xterm 复位到底复原了哪些模式，镜像的模式
 * 一定等于新快照。
 */
function invertModes(modes: string): string {
  return (modes.match(MODE_SET) ?? []).map((sequence) => sequence.slice(0, -1) + (sequence.endsWith('h') ? 'l' : 'h')).join('')
}

/**
 * 两次快照之间模式序列的差异，写成让镜像从 prevModes 走到 nextModes 的字节：
 * 先反向退出旧快照独有的序列，再发新快照独有的。
 *
 * 返回 null 表示表达不了（任一侧含备用屏切换，或串里混进了不是模式设置的序列），
 * 调用方整屏重放。返回空串表示模式没变。
 */
function modeDiff(prevModes: string, nextModes: string): string | null {
  if (SCREEN_SWITCH.test(prevModes) || SCREEN_SWITCH.test(nextModes)) return null
  const before = prevModes.match(MODE_SET) ?? []
  const after = nextModes.match(MODE_SET) ?? []
  if (before.join('') !== prevModes || after.join('') !== nextModes) return null
  const leftover = new Map<string, number>()
  for (const sequence of before) leftover.set(sequence, (leftover.get(sequence) ?? 0) + 1)
  const added: string[] = []
  for (const sequence of after) {
    const count = leftover.get(sequence) ?? 0
    if (count > 0) leftover.set(sequence, count - 1)
    else added.push(sequence)
  }
  const removed: string[] = []
  for (const [sequence, count] of leftover) if (count > 0) removed.push(sequence)
  return invertModes(removed.join('')) + added.join('')
}

/** 最后一个屏幕行里尾巴的起点：第一个光标定位序列；找不到返回 -1。 */
function findTailStart(segment: string): number {
  let i = 0
  while (i < segment.length) {
    if (segment.charCodeAt(i) === 0x1b) {
      const end = skipSequence(segment, i)
      if (CURSOR_POSITION.test(segment.slice(i, end))) return i
      i = Math.max(end, i + 1)
    } else {
      const next = segment.indexOf(ESC, i)
      i = next < 0 ? segment.length : next
    }
  }
  return -1
}

/** 一行去掉转义序列后的纯文本。 */
export function vtRowText(line: string): string {
  return line.replace(SEQUENCE, '')
}

/** 视觉上的空行：没有文字，也没有背景色。 */
export function isBlankRow(line: string): boolean {
  if (line === '') return true
  if (/[^ ]/.test(vtRowText(line))) return false
  return !BACKGROUND.test(line)
}

/**
 * 把一份 format vt 导出拆成行和尾巴。
 * @param content 桥接送来的导出文本（头部模式序列通常已被剥掉，由 bridgeModes 转告）
 * @param alt 桥接在头部看到过进入备用屏的序列
 * @param trimmed 桥接只保留了尾部的行
 * @param cursorVisible 桥接在头部看到的光标可见性（默认可见）
 * @param bridgeModes 桥接从头部剥下来的模式序列，原样转发
 */
export function parseVtSnapshot(content: string, cols: number, rows: number, alt = false, trimmed = false, cursorVisible = true, bridgeModes = ''): VtSnapshot {
  const segments = content.split(CRLF)
  const head = splitHead(segments[0] ?? '')
  segments[0] = head.rest
  const modes = (bridgeModes + head.modes).replace(DECCOLM, '')
  if (modes !== '') {
    // 模式序列是权威来源：备用屏、光标可见性都以它为准。
    alt = ALT_SCREEN_ON.test(modes)
    const hiddenAt = modes.lastIndexOf(CURSOR_HIDE)
    const shownAt = modes.lastIndexOf(CURSOR_SHOW)
    if (hiddenAt >= 0 || shownAt >= 0) cursorVisible = shownAt > hiddenAt
  }
  const last = segments.length - 1
  let tail = ''
  if (last >= 0) {
    const lastLine = segments[last] ?? ''
    const at = findTailStart(lastLine)
    if (at >= 0) {
      tail = lastLine.slice(at)
      segments[last] = lastLine.slice(0, at)
    }
  }
  // OSC 7（工作目录）里带一个 NUL 字节，xterm 不认。
  tail = tail.replaceAll('\u0000', '').replace(/\u001b\]7;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
  while (segments.length < rows) segments.unshift('')
  return { lines: segments, tail, cols, rows, alt, trimmed, cursorVisible, modes }
}

/**
 * 整屏重放：退出镜像上一帧的模式 → 终端复位 → 进入新快照的模式 → 重画最近的行。
 * 镜像此后与 next 完全一致（含模式、备用屏、光标可见性）。
 * @param prev 镜像上一帧的快照；首帧传 null
 */
export function buildFullPatch(next: VtSnapshot, prev: VtSnapshot | null = null): VtPatch {
  const keep = Math.max(next.rows, VT_LIMITS.keepLines)
  const lines = next.lines.length > keep ? next.lines.slice(next.lines.length - keep) : next.lines
  // 离开备用屏的序列要在复位之前发：它会把光标还回进入备用屏时的位置，复位再归零。
  let data = invertModes(prev === null ? '' : prev.modes) + ESC + 'c' + next.modes
  if (next.modes === '') data += (next.alt ? ALT_SCREEN : '') + (next.cursorVisible ? '' : CURSOR_HIDE)
  data += lines.join(CRLF) + next.tail
  return { kind: 'full', data, changedRows: lines.length, scrolled: 0 }
}

/**
 * 两次快照之间屏幕向下滚了多少行。
 *
 * 只看行数差会漏两种情况：回滚到顶后顶部被丢弃的行（行数不变但屏幕在动），
 * 以及桥接按字节截断导致两次快照的起点不同。所以用新快照回滚里第一行有
 * 文字的行（它一定还在）作锚点，回到旧快照里找它原来的位置。
 *
 * 返回 -1 表示历史变短或对不上，调用方整屏重放。
 */
function alignScroll(oldLines: string[], freshLines: string[], rows: number): number {
  const growth = freshLines.length - oldLines.length
  const oldScrollback = oldLines.length - rows
  const freshScrollback = freshLines.length - rows
  if (oldScrollback <= 0 || freshScrollback <= 0) return growth >= 0 ? growth : -1
  let anchor = -1
  for (let i = 0, guard = 0; i < freshScrollback && guard < VT_LIMITS.alignSearch; i += 1, guard += 1) {
    if (!isBlankRow(freshLines[i] ?? '')) {
      anchor = i
      break
    }
  }
  if (anchor < 0) return growth >= 0 ? growth : -1
  const low = Math.max(0, anchor - VT_LIMITS.alignSearch)
  const high = Math.min(oldLines.length - 1, anchor + VT_LIMITS.alignSearch)
  let best = -1
  let bestScore = 0
  for (let j = low; j <= high; j += 1) {
    if (oldLines[j] !== freshLines[anchor]) continue
    let score = 1
    for (let k = 1; k <= VT_LIMITS.alignWindow; k += 1) {
      if (anchor + k < freshLines.length && j + k < oldLines.length && freshLines[anchor + k] === oldLines[j + k]) score += 1
      if (anchor - k >= 0 && j - k >= 0 && freshLines[anchor - k] === oldLines[j - k]) score += 1
    }
    if (score > bestScore) {
      bestScore = score
      best = j
    }
  }
  if (best < 0) return -1
  return growth + (best - anchor)
}

function deltaPatch(old: VtSnapshot, next: VtSnapshot, rows: number, scrolled: number, tail: string): VtPatch {
  const freshLines = next.lines
  let data = RESET + ESC + '[r'
  // 镜像的光标可见性还停在上一次补丁之后。
  if (old.cursorVisible !== next.cursorVisible) data += next.cursorVisible ? CURSOR_SHOW : CURSOR_HIDE
  if (scrolled > 0) data += ESC + '[' + rows + ';1H' + '\n'.repeat(scrolled)
  let changed = 0
  for (let row = 1; row <= rows; row += 1) {
    const want = freshLines[freshLines.length - rows + row - 1] ?? ''
    const sourceRow = row + scrolled
    const have = sourceRow <= rows ? (old.lines[old.lines.length - rows + sourceRow - 1] ?? '') : ''
    if (have === want || (isBlankRow(have) && isBlankRow(want))) continue
    data += ROW_RESET + ESC + '[' + row + ';1H' + ERASE_LINE + want
    changed += 1
  }
  return { kind: 'delta', data: data + tail, changedRows: changed, scrolled }
}

/**
 * 生成让 xterm 从 prev 走到 next 的字节。prev 为 null、几何或备用屏变化、模式差异
 * 表达不了、历史变短、滚动太多时整屏重放；其余情况只发差出来的模式序列和变化的行。
 */
export function buildVtPatch(prev: VtSnapshot | null, next: VtSnapshot): VtPatch {
  if (prev === null || prev.cols !== next.cols || prev.rows !== next.rows || prev.alt !== next.alt) return buildFullPatch(next, prev)
  const modes = prev.modes === next.modes ? '' : modeDiff(prev.modes, next.modes)
  if (modes === null) return buildFullPatch(next, prev)
  const scrolled = alignScroll(prev.lines, next.lines, next.rows)
  if (scrolled < 0 || scrolled > VT_LIMITS.maxScrollLines) return buildFullPatch(next, prev)
  const patch = deltaPatch(prev, next, next.rows, scrolled, next.tail)
  return modes === '' ? patch : { ...patch, data: modes + patch.data }
}

/**
 * 一段补丁是不是整屏重放。整屏重放一定含终端复位（ESC c）；行补丁和模式序列里
 * 不会出现它。给日志和测试判断用。
 */
export function isFullReplay(data: string): boolean {
  return data.includes(ESC + 'c')
}
