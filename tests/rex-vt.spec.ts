import { describe, expect, it } from 'vitest'
import { buildFullPatch, buildVtPatch, isBlankRow, isFullReplay, parseVtSnapshot, vtRowText, VT_LIMITS, type VtSnapshot } from '../src/acp/rex-vt'

const ESC = '\u001b'
const CRLF = '\r\n'

/* ---------- 测试用的极简终端模型 ----------
 * 只认补丁会用到的序列（复位、光标定位、擦行、换行滚动），用来验证
 * 「快照 → 补丁 → xterm」之后屏幕和回滚确实等于快照本身。
 */
class FakeTerminal {
  lines: string[] = []
  row = 1
  col = 1
  /** 已打开的模式（问号开头的是 DEC 私有模式）。 */
  private readonly modes = new Set<string>()
  /** 写满最后一列后的延迟换行：和 xterm 一样等到下一个可打印字符才换行。 */
  pending = false
  constructor(readonly cols: number, readonly rows: number) {
    this.lines = Array.from({ length: rows }, () => '')
  }

  private linefeed(): void {
    if (this.row === this.rows) this.lines.push('')
    else this.row += 1
  }

  private put(text: string): void {
    const index = this.lines.length - this.rows + this.row - 1
    const current = this.lines[index] ?? ''
    this.lines[index] = (current + ' '.repeat(this.col - 1)).slice(0, this.col - 1) + text
  }

  write(data: string): void {
    let i = 0
    while (i < data.length) {
      const code = data.charCodeAt(i)
      if (code === 0x1b) {
        let end = '()*+-./#%'.includes(data.charAt(i + 1)) ? i + 3 : i + 2
        if (data.charCodeAt(i + 1) === 0x5b) {
          end = i + 2
          while (end < data.length && !(data.charCodeAt(end) >= 0x40 && data.charCodeAt(end) <= 0x7e)) end += 1
          end += 1
        } else if (data.charCodeAt(i + 1) === 0x5d) {
          const bel = data.indexOf('\u0007', i)
          const st = data.indexOf(ESC + '\\', i + 1)
          end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st + 2
        }
        this.sequence(data.slice(i, end))
        i = end
        continue
      }
      if (code === 0x0d) {
        this.col = 1
        this.pending = false
      } else if (code === 0x0a) {
        this.linefeed()
        this.pending = false
      } else if (code >= 0x20) {
        if (this.pending) {
          this.pending = false
          this.col = 1
          this.linefeed()
        }
        this.put(data.charAt(i))
        this.col += 1
        if (this.col > this.cols) {
          this.col = this.cols
          this.pending = true
        }
      }
      i += 1
    }
  }

  private sequence(seq: string): void {
    if (seq === ESC + 'c') {
      this.lines = Array.from({ length: this.rows }, () => '')
      this.row = 1
      this.col = 1
      this.pending = false
      this.modes.clear()
      return
    }
    if (!seq.startsWith(ESC + '[')) return
    const final = seq[seq.length - 1]
    if (final === 'h' || final === 'l') {
      const body = seq.slice(2, -1)
      if (/^[0-9;?]+$/.test(body)) {
        const priv = body.startsWith('?')
        for (const raw of (priv ? body.slice(1) : body).split(';')) {
          if (raw === '') continue
          const key = (priv ? '?' : '') + raw
          if (final === 'h') this.modes.add(key)
          else this.modes.delete(key)
        }
      }
    }
    const params = seq.slice(2, -1).split(';').map((value) => Number(value) || 0)
    if (final === 'H') {
      this.row = Math.min(this.rows, Math.max(1, params[0] || 1))
      this.col = Math.min(this.cols, Math.max(1, params[1] || 1))
      this.pending = false
    } else if (final === 'K') {
      const index = this.lines.length - this.rows + this.row - 1
      const current = this.lines[index] ?? ''
      this.lines[index] = current.slice(0, this.col - 1).padEnd(this.col - 1)
    } else if (final === 'X') {
      const index = this.lines.length - this.rows + this.row - 1
      const count = params[0] || 1
      const current = this.lines[index] ?? ''
      this.lines[index] = (current + ' '.repeat(this.col - 1)).slice(0, this.col - 1) + ' '.repeat(count) + (current + ' '.repeat(this.col - 1 + count)).slice(this.col - 1 + count)
    } else if (final === 'C') {
      this.col = Math.min(this.cols, this.col + (params[0] || 1))
    }
  }

  mode(param: string): boolean {
    return this.modes.has(param)
  }

  screen(): string[] {
    return this.lines.slice(this.lines.length - this.rows).map((line) => line.trimEnd())
  }

  scrollback(): string[] {
    return this.lines.slice(0, this.lines.length - this.rows).map((line) => line.trimEnd())
  }
}

/* ---------- Rex 那一侧的终端模型：既给出真实屏幕，又导出 format vt 文本 ---------- */
class RexSource {
  lines: string[] = []
  row = 1
  col = 1
  alt = false
  head = ''
  /** 行尾可以内联 OSC 8 之类的序列。 */
  decorate = (_text: string): string => ''
  constructor(readonly cols: number, readonly rows: number, readonly cap = Infinity) {
    this.lines = Array.from({ length: rows }, () => '')
  }

  get scrollback(): number {
    return this.lines.length - this.rows
  }

  private settle(): void {
    while (this.lines.length > this.cap + this.rows) this.lines.shift()
  }

  private newline(): void {
    if (this.row === this.rows) {
      this.lines.push('')
      this.settle()
    } else this.row += 1
    this.col = 1
  }

  print(text: string): void {
    for (const line of text.split('\n')) {
      this.put(line)
      this.newline()
    }
  }

  /** 像真终端一样自动换行；写满最后一列后停在行尾等下一个字符（延迟换行）。 */
  private put(text: string): void {
    if (this.col > this.cols) this.newline()
    while (text.length > 0) {
      const index = this.lines.length - this.rows + this.row - 1
      const current = this.lines[index] ?? ''
      const piece = text.slice(0, this.cols - this.col + 1)
      this.lines[index] = (current + ' '.repeat(this.col - 1)).slice(0, this.col - 1) + piece
      text = text.slice(piece.length)
      this.col += piece.length
      if (text.length > 0) this.newline()
    }
  }

  /** 原地改写屏幕第 r 行（进度条、TUI 重绘）。 */
  rewrite(r: number, text: string): void {
    this.lines[this.lines.length - this.rows + r - 1] = text
  }

  move(r: number, c: number): void {
    this.row = r
    this.col = c
  }

  clearScreen(): void {
    for (let r = 1; r <= this.rows; r += 1) this.lines[this.lines.length - this.rows + r - 1] = ''
    this.row = 1
    this.col = 1
  }

  clearAll(): void {
    this.lines = Array.from({ length: this.rows }, () => '')
    this.row = 1
    this.col = 1
  }

  screen(): string[] {
    return this.lines.slice(this.lines.length - this.rows).map((line) => line.trimEnd())
  }

  /** format vt：行以 CRLF 相连，最后跟光标位置；头部模式序列只在开头出现一次。 */
  export(): string {
    const body = this.lines.map((line) => this.encodeRow(line)).join(CRLF)
    return this.head + body + ESC + '[' + this.row + ';' + (this.col > this.cols ? this.cols : this.col) + 'H' + ESC + '[0m'
  }

  private encodeRow(line: string): string {
    const text = line.replace(/ +$/, '')
    const lead = text.length - text.trimStart().length
    const rest = text.slice(lead)
    if (lead === 0) return rest
    return lead > 3 && lead % 2 === 0 ? ESC + '[' + lead + 'C' + rest : ' '.repeat(lead) + rest
  }
}

function run(source: RexSource, fake: FakeTerminal, prev: VtSnapshot | null, trimmed = 0): VtSnapshot {
  let content = source.export()
  let head = source.head
  if (trimmed > 0 && source.lines.length > trimmed + source.rows) {
    content = source.lines.slice(source.lines.length - trimmed - source.rows).map((line) => source['encodeRow'](line)).join(CRLF)
    content += ESC + '[' + source.row + ';' + source.col + 'H' + ESC + '[0m'
    head = ''
  }
  // 桥接剥掉头部，把模式序列单独转告；截断帧没有头部（真实桥接会另取一小段开头）。
  const modes = trimmed > 0 ? '' : (head.match(/\u001b\[[0-9;?]*[hl]/g) ?? []).join('')
  if (content.startsWith(head)) content = content.slice(head.length)
  const snapshot = parseVtSnapshot(content, source.cols, source.rows, false, trimmed > 0, true, modes)
  const patch = buildVtPatch(prev, snapshot)
  fake.write(patch.data)
  return snapshot
}

describe('rex vt 快照解析', () => {
  it('拆出行、尾巴和备用屏标记，丢掉 NUL 与 OSC 7', () => {
    const content = ESC + '[?2004h' + ESC + '[?1049h' + 'one' + CRLF + 'two' + ESC + ']8;;https://example.com/a' + ESC + '\\x' + ESC + ']8;;' + ESC + '\\' + CRLF + '' + ESC + '[2;9H' + ESC + '[0m' + ESC + ']7;file://host/tmp\u0000' + ESC + '\\' + ESC + '(0'
    const snapshot = parseVtSnapshot(content, 40, 3)
    expect(snapshot.alt).toBe(true)
    expect(snapshot.lines).toEqual(['one', 'two' + ESC + ']8;;https://example.com/a' + ESC + '\\x' + ESC + ']8;;' + ESC + '\\', ''])
    expect(snapshot.tail).toBe(ESC + '[2;9H' + ESC + '[0m' + ESC + '(0')
  })

  it('行数不足一屏时在顶部补空行', () => {
    const snapshot = parseVtSnapshot('x' + ESC + '[1;2H', 10, 4)
    expect(snapshot.lines).toEqual(['', '', '', 'x'])
  })

  it('识别空行与纯文本', () => {
    expect(isBlankRow('')).toBe(true)
    expect(isBlankRow(ESC + '[0m' + ESC + '[48;5;2m' + ESC + '[80X' + ESC + '[80C' + ESC + '[0m')).toBe(false)
    expect(isBlankRow('   ')).toBe(true)
    expect(isBlankRow(ESC + '[44m    ')).toBe(false)
    expect(vtRowText(ESC + '[31m' + 'red' + ESC + '[0m')).toBe('red')
  })
})

describe('rex vt 增量补丁', () => {
  it('首帧整屏重放，带出备用屏标记', () => {
    const source = new RexSource(20, 5)
    source.print('alpha\nbeta')
    source.head = ESC + '[?1049h' + ESC + '[?2004h'
    const fake = new FakeTerminal(20, 5)
    const snapshot = run(source, fake, null)
    expect(snapshot.alt).toBe(true)
    expect(snapshot.modes).toBe(ESC + '[?1049h' + ESC + '[?2004h')
    expect(fake.screen()).toEqual(source.screen())
    expect(source.export()).toContain(ESC + '[?1049h')
    expect(fake.mode('?1049')).toBe(true)
    expect(fake.mode('?2004')).toBe(true)
  })

  it('模式变化走增量：先退出上一帧独有的模式，再进入新模式，只重画变化的行', () => {
    const source = new RexSource(20, 5)
    source.print('one\ntwo')
    source.head = ESC + '[?2004h' + ESC + '[?1000h' + ESC + '[?1006h'
    const fake = new FakeTerminal(20, 5)
    let snapshot = run(source, fake, null)
    expect(fake.mode('?2004')).toBe(true)
    expect(fake.mode('?1000')).toBe(true)
    expect(fake.mode('?1006')).toBe(true)
    source.print('three')
    const delta = buildVtPatch(snapshot, parseVtSnapshot(source.export(), 20, 5))
    expect(delta.kind).toBe('delta')
    source.head = ESC + '[?1h' + ESC + '[?25l'
    source.print('four')
    const switched = buildVtPatch(snapshot, parseVtSnapshot(source.export(), 20, 5))
    expect(switched.kind).toBe('delta')
    // 没有终端复位：模式差异表达成「退旧的、进新的」几条序列，接在行补丁前面。
    expect(isFullReplay(switched.data)).toBe(false)
    expect(switched.data.startsWith(ESC + '[?2004l' + ESC + '[?1000l' + ESC + '[?1006l' + ESC + '[?1h' + ESC + '[?25l' + ESC + '[0m' + ESC + '[r')).toBe(true)
    // one / two 没变，不重画；只画 three 和 four。
    expect(switched.data).not.toContain('one')
    expect(switched.changedRows).toBe(2)
    snapshot = run(source, fake, snapshot)
    expect(snapshot.modes).toBe(ESC + '[?1h' + ESC + '[?25l')
    expect(snapshot.cursorVisible).toBe(false)
    expect(fake.mode('?2004')).toBe(false)
    expect(fake.mode('?1000')).toBe(false)
    expect(fake.mode('?1')).toBe(true)
    expect(fake.screen()).toEqual(source.screen())
  })

  it('只差一条模式时只发一条：zsh 每条命令前后翻一次括号粘贴', () => {
    const source = new RexSource(20, 5)
    source.print('$ prompt')
    source.head = ESC + '[?2004h'
    const fake = new FakeTerminal(20, 5)
    let snapshot = run(source, fake, null)
    // 前台命令执行期间 zle 不活跃，括号粘贴被关掉。
    source.head = ''
    source.print('running')
    const off = buildVtPatch(snapshot, parseVtSnapshot(source.export(), 20, 5))
    expect(off.kind).toBe('delta')
    expect(off.data.startsWith(ESC + '[?2004l' + ESC + '[0m' + ESC + '[r')).toBe(true)
    snapshot = run(source, fake, snapshot)
    expect(fake.mode('?2004')).toBe(false)
    // 回到提示符又打开。
    source.head = ESC + '[?2004h'
    source.print('$ prompt')
    const on = buildVtPatch(snapshot, parseVtSnapshot(source.export(), 20, 5))
    expect(on.kind).toBe('delta')
    expect(on.data.startsWith(ESC + '[?2004h' + ESC + '[0m' + ESC + '[r')).toBe(true)
    run(source, fake, snapshot)
    expect(fake.mode('?2004')).toBe(true)
    expect(fake.screen()).toEqual(source.screen())
  })

  it('备用屏里换模式、模式串里混进别的序列时才整屏重放', () => {
    const content = ESC + '[?1049h' + ESC + '[?2004h' + '~ vim' + ESC + '[1;1H' + ESC + '[0m'
    const plain = parseVtSnapshot(content, 40, 2)
    const mouse = parseVtSnapshot(ESC + '[?1049h' + ESC + '[?2004h' + ESC + '[?1000h' + ESC + '[?1006h' + '~ vim' + ESC + '[1;1H' + ESC + '[0m', 40, 2)
    // 两侧都在备用屏、只有模式不同：备用屏序列不能用增量表达，整屏重放并先退出上一帧的模式。
    const inAlt = buildVtPatch(plain, mouse)
    expect(inAlt.kind).toBe('full')
    expect(isFullReplay(inAlt.data)).toBe(true)
    // 只有一行内容、屏幕两行：快照在顶部补了一个空行。
    expect(inAlt.data.startsWith(ESC + '[?1049l' + ESC + '[?2004l' + ESC + 'c' + ESC + '[?1049h' + ESC + '[?2004h' + ESC + '[?1000h' + ESC + '[?1006h' + CRLF + '~ vim')).toBe(true)
    // 桥接把不是模式设置的序列（比如清制表位）也转告了：不猜语义，整屏重放。
    const odd = { ...mouse, alt: false, modes: ESC + '[?1000h' + ESC + '[3g' }
    const shell = parseVtSnapshot('$ shell' + ESC + '[1;1H', 40, 2, false, false, true, ESC + '[?2004h')
    const fromOdd = buildVtPatch(shell, odd)
    expect(fromOdd.kind).toBe('full')
    expect(fromOdd.data.startsWith(ESC + '[?2004l' + ESC + 'c')).toBe(true)
    // 历史对不上时同样整屏重放，并且也先退出上一帧的模式。
    const reset = buildVtPatch(mouse, parseVtSnapshot('only' + ESC + '[1;1H', 40, 2))
    expect(reset.kind).toBe('full')
    expect(reset.data.startsWith(ESC + '[?1049l' + ESC + '[?2004l' + ESC + '[?1000l' + ESC + '[?1006l' + ESC + 'c')).toBe(true)
  })

  it('132 列模式不转发，光标可见性以模式序列为准', () => {
    const snapshot = parseVtSnapshot('x' + ESC + '[1;1H', 80, 24, false, false, true, ESC + '[?3h' + ESC + '[?7l' + ESC + '[?25l')
    expect(snapshot.modes).toBe(ESC + '[?7l' + ESC + '[?25l')
    expect(snapshot.cursorVisible).toBe(false)
    expect(snapshot.alt).toBe(false)
    const patch = buildFullPatch(snapshot)
    expect(patch.data.startsWith(ESC + 'c' + ESC + '[?7l' + ESC + '[?25l')).toBe(true)
  })

  it('内容里自带头部时（没有桥接转告），模式序列从内容里读', () => {
    const snapshot = parseVtSnapshot(ESC + '[?2004h' + ESC + '[?1049h' + 'vim' + ESC + '[1;1H' + ESC + '[0m', 40, 1)
    expect(snapshot.modes).toBe(ESC + '[?2004h' + ESC + '[?1049h')
    expect(snapshot.alt).toBe(true)
    expect(snapshot.lines).toEqual(['vim'])
  })

  it('新输出只滚屏，不重写没变的行', () => {
    const source = new RexSource(30, 8)
    source.print(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8'].join('\n'))
    const fake = new FakeTerminal(30, 8)
    let snapshot = run(source, fake, null)
    expect(fake.screen()).toEqual(source.screen())
    source.print('l9')
    const patch = buildVtPatch(snapshot, parseVtSnapshot(source.export(), 30, 8))
    expect(patch.kind).toBe('delta')
    expect(patch.scrolled).toBe(1)
    expect(patch.changedRows).toBe(1)
    expect(patch.data).not.toContain('l8')
    snapshot = run(source, fake, snapshot)
    expect(fake.screen()).toEqual(source.screen())
    expect(fake.scrollback()).toEqual(['l1', 'l2'])
  })

  it('回滚到顶后顶部被丢弃，滚动行数仍然正确', () => {
    const source = new RexSource(30, 6, 4)
    ;['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].forEach((line) => source.print(line))
    const fake = new FakeTerminal(30, 6)
    let snapshot = run(source, fake, null)
    expect(fake.screen()).toEqual(source.screen())
    expect(fake.scrollback()).toEqual(source.lines.slice(0, 4).map((l) => l.trimEnd()))
    for (let round = 0; round < 5; round += 1) {
      source.print('n' + round)
      const patch = buildVtPatch(snapshot, parseVtSnapshot(source.export(), 30, 6))
      expect(patch.kind).toBe('delta')
      expect(patch.scrolled).toBe(1)
      snapshot = run(source, fake, snapshot)
      expect(fake.screen()).toEqual(source.screen())
      expect(fake.lines.slice(-10).map((l) => l.trimEnd())).toEqual(source.lines.map((l) => l.trimEnd()))
    }
  })

  it('快照被按字节截掉开头时按锚点对齐', () => {
    const source = new RexSource(30, 6)
    for (let i = 0; i < 60; i += 1) source.print('line-' + i)
    const fake = new FakeTerminal(30, 6)
    let snapshot = run(source, fake, null, 20)
    expect(fake.screen()).toEqual(source.screen())
    for (let i = 60; i < 90; i += 1) {
      source.print('line-' + i)
      snapshot = run(source, fake, snapshot, 20 + (i % 3))
      expect(fake.screen()).toEqual(source.screen())
    }
    expect(fake.scrollback().slice(-6)).toEqual(source.lines.slice(0, -6).slice(-6).map((l) => l.trimEnd()))
  })

  it('只动光标时补丁只有几十字节', () => {
    const source = new RexSource(80, 24)
    source.print('hello world')
    const fake = new FakeTerminal(80, 24)
    const first = run(source, fake, null)
    source.move(3, 5)
    const patch = buildVtPatch(first, parseVtSnapshot(source.export(), 80, 24))
    expect(patch.kind).toBe('delta')
    expect(patch.changedRows).toBe(0)
    expect(patch.data.length).toBeLessThan(40)
    expect(patch.data.endsWith(ESC + '[3;5H' + ESC + '[0m')).toBe(true)
  })

  it('改写中间一行只重写那一行，并带上光标处样式', () => {
    const source = new RexSource(40, 10)
    source.print('top\nmiddle\nbottom')
    const fake = new FakeTerminal(40, 10)
    const first = run(source, fake, null)
    source.rewrite(2, ESC + '[7m' + 'middle!' + ESC + '[0m')
    source.move(2, 1)
    const next = parseVtSnapshot(source.export(), 40, 10)
    next.tail = ESC + '[2;1H' + ESC + '[0m' + ESC + '[7m'
    const patch = buildVtPatch(first, next)
    expect(patch.changedRows).toBe(1)
    expect(patch.data).toContain(ESC + '[2;1H' + ESC + '[0K' + ESC + '[7m' + 'middle!')
    expect(patch.data).not.toContain('top')
    expect(patch.data).not.toContain('bottom')
    expect(patch.data.endsWith(ESC + '[0m' + ESC + '[7m')).toBe(true)
  })

  it('清屏、离开备用屏、尺寸变化、历史变短都整屏重放', () => {
    const source = new RexSource(30, 8)
    source.print('a\nb\nc')
    const fake = new FakeTerminal(30, 8)
    let snapshot = run(source, fake, null)
    source.head = ESC + '[?1049h'
    source.clearAll()
    source.print('vim')
    snapshot = run(source, fake, snapshot)
    expect(snapshot.alt).toBe(true)
    expect(fake.screen()[0]).toBe('vim')
    source.head = ''
    source.clearAll()
    source.print('shell again')
    snapshot = run(source, fake, snapshot)
    expect(snapshot.alt).toBe(false)
    expect(fake.screen()[0]).toBe('shell again')
    expect(fake.screen()[1]).toBe('')
    const resized = parseVtSnapshot(source.export(), 30, 10)
    expect(buildVtPatch(snapshot, resized).kind).toBe('full')
    for (let i = 0; i < 12; i += 1) source.print('hist' + i)
    snapshot = run(source, fake, snapshot)
    expect(snapshot.lines.length).toBeGreaterThan(8)
    const shorter = parseVtSnapshot('only' + ESC + '[1;5H', 30, 8)
    expect(buildVtPatch(snapshot, shorter).kind).toBe('full')
  })

  it('整屏重放只带最近的一批行', () => {
    const source = new RexSource(20, 10)
    for (let i = 0; i < VT_LIMITS.keepLines + 500; i += 1) source.print('r' + i)
    const patch = buildVtPatch(null, parseVtSnapshot(source.export(), 20, 10))
    expect(patch.changedRows).toBe(VT_LIMITS.keepLines)
    const firstKept = source.lines[source.lines.length - VT_LIMITS.keepLines]
    expect(patch.data.startsWith(ESC + 'c' + firstKept + CRLF)).toBe(true)
    expect(patch.data).not.toContain('r100\r\n')
  })
})

describe('rex vt 随机回放', () => {
  it('两千步随机操作后镜像的屏幕始终等于源终端', () => {
    let seed = 20261207
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    const cols = 40
    const rows = 12
    const source = new RexSource(cols, rows, 60 + random(200))
    const fake = new FakeTerminal(cols, rows)
    let snapshot: VtSnapshot | null = null
    let deltas = 0
    let fulls = 0
    for (let step = 0; step < 2000; step += 1) {
      const choice = random(100)
      if (choice < 55) source.print('step-' + step + '-' + 'x'.repeat(random(cols - 12)))
      else if (choice < 75) for (let i = 0; i < 1 + random(5); i += 1) source.print('burst-' + step + '-' + i)
      else if (choice < 85) source.rewrite(1 + random(rows), 'rewritten-' + step + '-' + random(100))
      else if (choice < 90) source.move(1 + random(rows), 1 + random(cols))
      else if (choice < 93) source.clearScreen()
      else if (choice < 95) source.clearAll()
      else source.print('')
      const trimmed = random(4) === 0 ? 30 + random(50) : 0
      const before = snapshot
      snapshot = run(source, fake, snapshot, trimmed)
      expect(fake.screen(), 'step ' + step).toEqual(source.screen())
      if (before === null) fulls += 1
      if (trimmed === 0 && source.cap >= 10000) expect(fake.scrollback(), 'scrollback step ' + step).toEqual(source.lines.slice(0, -rows).map((l) => l.trimEnd()))
      if (before !== null && fake.screen().length === rows) deltas += 1
    }
    expect(fulls).toBeGreaterThanOrEqual(1)
    expect(deltas).toBeGreaterThan(1000)
  })
})

describe('rex vt 光标可见性', () => {
  it('隐藏时整屏重放带 ESC[?25l，恢复时增量补丁带 ESC[?25h，没变时不带', () => {
    const source = new RexSource(20, 5)
    source.print('tui')
    const hidden = parseVtSnapshot(source.export(), 20, 5, false, false, false)
    expect(hidden.cursorVisible).toBe(false)
    const full = buildVtPatch(null, hidden)
    expect(full.kind).toBe('full')
    expect(full.data.startsWith(ESC + 'c' + ESC + '[?25l')).toBe(true)
    const shown = parseVtSnapshot(source.export(), 20, 5, false, false, true)
    const delta = buildVtPatch(hidden, shown)
    expect(delta.kind).toBe('delta')
    expect(delta.data.startsWith(ESC + '[0m' + ESC + '[r' + ESC + '[?25h')).toBe(true)
    expect(buildVtPatch(shown, parseVtSnapshot(source.export(), 20, 5)).data).not.toContain(ESC + '[?25')
    expect(buildVtPatch(hidden, hidden).data).not.toContain(ESC + '[?25')
  })
})
