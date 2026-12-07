// @vitest-environment jsdom
// 用真实 @xterm/xterm 6 验证补丁的终端语义：模式转发（括号粘贴、鼠标、应用光标键）、
// 备用屏进出、光标落点、增量补丁不扰动模式。假终端模型（rex-vt.spec.ts）证明不了这些。
import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildFullPatch, buildVtPatch, parseVtSnapshot } from '../src/acp/rex-vt.ts'

const ESC = '\u001b'
const COLS = 80
const ROWS = 24

/** 按 rex format vt 的导出形状拼一份快照：模式头 + 行（CRLF 连接）+ 光标 + SGR 复位。 */
function vtContent(lines: string[], cursor: { row: number; col: number }, modes = ''): string {
  return modes + lines.join('\r\n') + ESC + '[' + cursor.row + ';' + cursor.col + 'H' + ESC + '[0m'
}

function lines(count: number, text: (index: number) => string): string[] {
  return Array.from({ length: count }, (_, index) => text(index))
}

describe('rex vt 补丁在真实 xterm 上的语义', () => {
  let terminal: Terminal
  let host: HTMLDivElement

  beforeEach(() => {
    window.matchMedia = vi.fn((query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }))
    host = document.createElement('div')
    document.body.appendChild(host)
    terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000 })
    terminal.open(host)
  })

  afterEach(() => {
    terminal.dispose()
    host.remove()
  })

  const render = (data: string): Promise<void> =>
    new Promise((resolve, reject) => {
      try {
        terminal.write(data, () => resolve())
      } catch (error) {
        reject(error)
      }
    })
  // xterm 的 getLine 以整个缓冲区（回滚区 + 屏幕）计，屏幕首行在 length - rows 处。
  const screen = (): string[] => {
    const buffer = terminal.buffer.active
    const top = buffer.length - terminal.rows
    return Array.from({ length: ROWS }, (_, row) => buffer.getLine(top + row)?.translateToString(true) ?? '')
  }

  it('应用设了括号粘贴、鼠标、应用光标键：镜像照收，客户端才知道要多行粘贴、上报鼠标', async () => {
    const content = vtContent(lines(ROWS, (index) => (index === 0 ? '$ prompt' : '')), { row: 1, col: 9 }, ESC + '[?2004h' + ESC + '[?1000h' + ESC + '[?1006h' + ESC + '[?1h')
    const snapshot = parseVtSnapshot(content, COLS, ROWS)
    await render(buildFullPatch(snapshot).data)
    expect(terminal.modes.bracketedPasteMode).toBe(true)
    expect(terminal.modes.mouseTrackingMode).toBe('vt200')
    expect(terminal.modes.applicationCursorKeysMode).toBe(true)
    expect(screen()[0]).toBe('$ prompt')
    expect([terminal.buffer.active.cursorX, terminal.buffer.active.cursorY]).toEqual([8, 0])
  })

  it('应用关掉模式（导出头里不再列出）：增量补丁先反向关掉旧模式，镜像回到默认', async () => {
    const on = parseVtSnapshot(
      vtContent(lines(ROWS, (index) => (index === 0 ? 'vim' : '')), { row: 1, col: 4 }, ESC + '[?2004h' + ESC + '[?1000h' + ESC + '[?1006h' + ESC + '[?1h'),
      COLS,
      ROWS,
    )
    await render(buildFullPatch(on).data)
    expect(terminal.modes.bracketedPasteMode).toBe(true)

    const off = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 0 ? '$ back' : '')), { row: 1, col: 7 }), COLS, ROWS)
    const patch = buildVtPatch(on, off)
    // 模式变化不再整屏重放：差异写成「退旧的」几条序列，接在行补丁前面。
    expect(patch.kind).toBe('delta')
    expect(patch.data.startsWith(ESC + '[?2004l' + ESC + '[?1000l' + ESC + '[?1006l' + ESC + '[?1l' + ESC + '[0m' + ESC + '[r')).toBe(true)
    await render(patch.data)
    expect(terminal.modes.bracketedPasteMode).toBe(false)
    expect(terminal.modes.mouseTrackingMode).toBe('none')
    expect(terminal.modes.applicationCursorKeysMode).toBe(false)
    expect(screen()[0]).toBe('$ back')
  })

  it('括号粘贴来回翻（zsh 每条命令翻一次）：每帧只发一条模式序列，光标落点不受影响', async () => {
    const prompt = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 23 ? '$ prompt' : '')), { row: 24, col: 9 }, ESC + '[?2004h'), COLS, ROWS)
    await render(buildFullPatch(prompt).data)
    expect(terminal.modes.bracketedPasteMode).toBe(true)

    const running = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 23 ? 'building…' : '')), { row: 24, col: 11 }), COLS, ROWS)
    const off = buildVtPatch(prompt, running)
    expect(off.kind).toBe('delta')
    expect(off.data.startsWith(ESC + '[?2004l' + ESC + '[0m' + ESC + '[r')).toBe(true)
    await render(off.data)
    expect(terminal.modes.bracketedPasteMode).toBe(false)
    expect(screen()[23]).toBe('building…')
    expect([terminal.buffer.active.cursorX, terminal.buffer.active.cursorY]).toEqual([10, 23])

    const back = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 23 ? '$ again' : '')), { row: 24, col: 8 }, ESC + '[?2004h'), COLS, ROWS)
    const on = buildVtPatch(running, back)
    expect(on.kind).toBe('delta')
    expect(on.data.startsWith(ESC + '[?2004h' + ESC + '[0m' + ESC + '[r')).toBe(true)
    await render(on.data)
    expect(terminal.modes.bracketedPasteMode).toBe(true)
    expect(screen()[23]).toBe('$ again')
    expect([terminal.buffer.active.cursorX, terminal.buffer.active.cursorY]).toEqual([7, 23])
  })

  it('备用屏：进得去、出得来，出来后画面是新快照的内容', async () => {
    const primary = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 23 ? '$ shell' : '')), { row: 24, col: 8 }), COLS, ROWS)
    await render(buildFullPatch(primary).data)
    const alt = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 0 ? '~ vim' : '')), { row: 1, col: 6 }, ESC + '[?1049h'), COLS, ROWS)
    const enter = buildVtPatch(primary, alt)
    expect(enter.kind).toBe('full')
    await render(enter.data)
    expect(terminal.buffer.active.type).toBe('alternate')
    expect(screen()[0]).toBe('~ vim')

    const back = parseVtSnapshot(vtContent(lines(ROWS, (index) => (index === 23 ? '$ after vim' : '')), { row: 24, col: 13 }), COLS, ROWS)
    const leave = buildVtPatch(alt, back)
    expect(leave.kind).toBe('full')
    expect(leave.data.startsWith(ESC + '[?1049l' + ESC + 'c')).toBe(true)
    await render(leave.data)
    expect(terminal.buffer.active.type).toBe('normal')
    expect(screen()[23]).toBe('$ after vim')
    expect(screen()[0]).toBe('')
  })

  it('增量补丁只动变化的行：模式与未变的行保持原样', async () => {
    const first = parseVtSnapshot(
      vtContent(['history 1', 'history 2', ...lines(ROWS, (index) => (index === 23 ? '$ one' : ''))], { row: 24, col: 6 }, ESC + '[?2004h' + ESC + '[?1h'),
      COLS,
      ROWS,
    )
    await render(buildFullPatch(first).data)
    const second = parseVtSnapshot(
      vtContent(['history 1', 'history 2', ...lines(ROWS, (index) => (index === 22 ? 'output line' : index === 23 ? '$ two' : ''))], { row: 24, col: 6 }, ESC + '[?2004h' + ESC + '[?1h'),
      COLS,
      ROWS,
    )
    const patch = buildVtPatch(first, second)
    expect(patch.kind).toBe('delta')
    await render(patch.data)
    expect(terminal.modes.bracketedPasteMode).toBe(true)
    expect(terminal.modes.applicationCursorKeysMode).toBe(true)
    expect(screen()[22]).toBe('output line')
    expect(screen()[23]).toBe('$ two')
    expect([terminal.buffer.active.cursorX, terminal.buffer.active.cursorY]).toEqual([5, 23])
  })

  it('滚动增量：镜像回滚区等于源回滚区，屏幕等于源屏幕', async () => {
    const page = (start: number): string[] => lines(ROWS, (index) => 'line ' + (start + index))
    const first = parseVtSnapshot(vtContent(page(1), { row: ROWS, col: 1 }), COLS, ROWS)
    await render(buildFullPatch(first).data)
    // 源终端滚了 3 行，底部多出 3 行新输出。
    const scrolled = [...page(1).slice(3), 'new 1', 'new 2', 'new 3']
    const second = parseVtSnapshot(vtContent(scrolled, { row: ROWS, col: 1 }), COLS, ROWS)
    const patch = buildVtPatch(first, second)
    expect(patch.kind).toBe('delta')
    await render(patch.data)
    expect(screen()).toEqual(scrolled)
    expect(terminal.buffer.active.type).toBe('normal')
  })
})
