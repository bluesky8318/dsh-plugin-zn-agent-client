import { execFile as realExecFile, spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { CliTerminalController } from '../src/acp/cli-terminal.ts'
import type { TerminalBackend, TerminalBackendLaunch, TerminalHandle, TerminalHandleListener } from '../src/acp/cli-terminal.ts'
import { herdrTerminalTabSuffix } from '../src/acp/herdr-terminal.ts'
import { BridgeFrameReader, REX_BRIDGE_LUA, REX_SCOUT_LUA } from '../src/acp/rex-bridge.ts'
import type { RexBridgeConfig, RexBridgeEvent } from '../src/acp/rex-bridge.ts'
import { RexBridgeHandle, RexTerminalBackend } from '../src/acp/rex-terminal.ts'
import type { RexExecFile, RexSpawn } from '../src/acp/rex-terminal.ts'

const run = promisify(realExecFile)
const fakeBridgePath = fileURLToPath(new URL('./support/fake-rex-bridge.mjs', import.meta.url))
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(15)
  }
}

interface FakeBlock {
  block_id: string
  label?: string
  exited?: boolean
  exit_code?: number
}

interface FakeState {
  seq: number
  sessionSeq?: number
  current?: string
  blocks: FakeBlock[]
  sessions: { session_id: string; label: string; cwd: string }[]
  serverDown?: boolean
  version?: string
}

const fixtures: FakeRex[] = []

/** 假的 rex CLI + 假的桥接进程：状态在 JSON 文件里，命名管道、子进程、帧解析都是真的。 */
class FakeRex {
  readonly dir: string
  readonly statePath: string
  readonly logPath: string
  readonly env: NodeJS.ProcessEnv
  readonly execCalls: string[][] = []
  readonly spawnCalls: { args: string[]; config: RexBridgeConfig }[] = []
  readonly diagnostics: string[] = []
  /** 假 rex 的状态只有一个来源：状态文件（桥接进程也在改它）。读出来、改完、整体写回。 */
  get state(): FakeState {
    return JSON.parse(readFileSync(this.statePath, 'utf8')) as FakeState
  }
  set state(value: FakeState) {
    writeFileSync(this.statePath, JSON.stringify(value))
  }
  private readonly children: ChildProcess[] = []
  private readonly bridgeEnv: Record<string, string>

  private constructor(dir: string, bridgeEnv: Record<string, string>) {
    this.dir = dir
    this.statePath = join(dir, 'state.json')
    this.logPath = join(dir, 'bridge.log')
    this.bridgeEnv = bridgeEnv
    this.env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }
    this.state = { seq: 0, blocks: [], sessions: [] }
  }

  static async create(bridgeEnv: Record<string, string> = {}): Promise<FakeRex> {
    const dir = await fsp.mkdtemp(join(tmpdir(), 'zn-fake-rex-'))
    const fixture = new FakeRex(dir, bridgeEnv)
    fixtures.push(fixture)
    return fixture
  }

  /** 桥接进程会改状态文件（建块、关块），断言前要重新读。 */
  readState(): FakeState {
    return JSON.parse(readFileSync(this.statePath, 'utf8')) as FakeState
  }

  log(): Array<Record<string, unknown>> {
    if (!existsSync(this.logPath)) return []
    return readFileSync(this.logPath, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  backend(overrides: Partial<ConstructorParameters<typeof RexTerminalBackend>[0]> = {}): RexTerminalBackend {
    return new RexTerminalBackend({
      executable: process.execPath,
      env: this.env,
      diagnostic: (message) => {
        this.diagnostics.push(message)
      },
      execFile: this.execFile,
      spawn: this.spawn,
      // 管道目录落在夹具目录里：用例漏等收尾时 afterEach 的 destroy() 也能兜底清掉。
      fifoDir: this.dir,
      ...overrides,
    })
  }

  async catCount(fifo: string): Promise<number> {
    const { stdout } = await run('ps', ['-axo', 'pid=,command='])
    return stdout.split('\n').filter((line) => line.trim().endsWith('cat ' + fifo)).length
  }

  async destroy(): Promise<void> {
    for (const child of this.children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const { stdout } = await run('ps', ['-axo', 'pid=,command='])
    for (const line of stdout.split('\n')) {
      if (!line.includes('cat ') || !line.includes(this.dir)) continue
      const pid = Number(line.trim().split(/\s+/)[0])
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // 已退出。
        }
      }
    }
    await sleep(50)
    await fsp.rm(this.dir, { recursive: true, force: true })
  }

  readonly execFile: RexExecFile = async (_file, args, options) => {
    // Rex server 是用户唯一的 server：任何命令都不许 autostart。
    if (args[0] !== '--autostart=false') throw new Error('autostart 必须保持关闭：' + args.join(' '))
    this.execCalls.push(args)
    const rest = args.slice(1)
    if (rest[0] === 'version') return { stdout: this.state.version ?? 'rex 9.9.9-fake\n', stderr: '' }
    if (rest[0] === 'ls') {
      if (this.readState().serverDown === true) throw new Error('dial unix /Users/me/Library/Application Support/rex/server.sock: connect: connection refused')
      return { stdout: JSON.stringify({ sessions: this.state.sessions.map((item) => ({ session_id: item.session_id, label: item.label })) }), stderr: '' }
    }
    if (rest[0] === 'new') {
      // 会话编号自己记，不碰块编号（块是桥接进程编号的）。
      const next = this.readState()
      next.sessionSeq = (next.sessionSeq ?? 0) + 1
      const session = { session_id: 'session:' + String(next.sessionSeq), label: rest[1] ?? '', cwd: rest[3] ?? '' }
      next.sessions.push(session)
      this.state = next
      return { stdout: JSON.stringify({ session_id: session.session_id, initial_windows: [] }), stderr: '' }
    }
    if (rest[0] === 'do' && rest[1] === '-e' && rest[2] === REX_SCOUT_LUA) {
      const config = JSON.parse(options.env?.ZN_REX_SCOUT_CONFIG ?? '{}') as { op?: string; label?: string; prefix?: string; suffix?: string }
      if (config.op === 'scout') {
        return { stdout: JSON.stringify({ type: 'sessions', sessions: this.state.sessions.map((item) => ({ ...item })) }) + '\n', stderr: '' }
      }
      if (config.op === 'close') {
        const next = this.readState()
        const before = next.blocks.length
        const owned = (label: string): boolean => {
          if (label === config.label) return true
          return config.prefix !== undefined && config.suffix !== undefined && label.startsWith(config.prefix) && label.endsWith(config.suffix)
        }
        next.blocks = next.blocks.filter((item) => !owned(item.label ?? ''))
        this.state = next
        return { stdout: JSON.stringify({ type: 'closed', count: before - next.blocks.length }) + '\n', stderr: '' }
      }
    }
    throw new Error('unexpected fake rex command: ' + args.join(' '))
  }

  readonly spawn: RexSpawn = (_file, args, options) => {
    const config = JSON.parse(options.env.ZN_REX_BRIDGE_CONFIG ?? '{}') as RexBridgeConfig
    this.spawnCalls.push({ args, config })
    const child = nodeSpawn(process.execPath, [fakeBridgePath], {
      env: { ...this.bridgeEnv, ...options.env, ZN_FAKE_REX_STATE: this.statePath, ZN_FAKE_REX_LOG: this.logPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.children.push(child)
    return child
  }
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.destroy()
})

const SPEC: TerminalBackendLaunch = {
  id: 'session-1:qoder',
  displayName: 'Qoder CLI',
  argv: ['/bin/zsh', '-il', '-c', 'qoder'],
  cwd: '/tmp/fake-work',
  cols: 100,
  rows: 30,
  env: { ZN_TEST: '1' },
  reuse: true,
  incremental: true,
}
const OWNED_LABEL = 'DSH · Qoder CLI · ' + herdrTerminalTabSuffix(SPEC.id)

interface HandleRig {
  handle: RexBridgeHandle
  fifo: string
  chunks: string[]
  drained: Promise<void>
  warnings: string[]
  order: string[]
  finals: () => number
  closeBlockCalls: () => number
}

async function openRig(
  fixture: FakeRex,
  options: { label?: string; block?: string; noCreate?: boolean; restartDelaysMs?: number[]; incremental?: boolean } = {},
): Promise<HandleRig> {
  const dir = await fsp.mkdtemp(join(fixture.dir, 'handle-'))
  const fifo = join(dir, 'bridge.fifo')
  await run('mkfifo', ['-m', '600', fifo])
  const label = options.label ?? 'DSH · Unit · 0123456789'
  const warnings: string[] = []
  const order: string[] = []
  let finals = 0
  let closeBlockCalls = 0
  const config: RexBridgeConfig = { session: 'session:test', fifo }
  if (options.block === undefined) config.find = label
  else config.block = options.block
  if (options.noCreate !== true) {
    config.create = {
      window_label: label,
      label,
      replace: false,
      options: { command: ['/bin/zsh', '-il', '-c', 'qoder'], cwd: '/tmp', env: { ZN_TEST: '1' } },
    }
  }
  const handle = new RexBridgeHandle({
    executable: '/fake/bin/rex',
    config,
    env: fixture.env,
    incremental: options.incremental ?? true,
    spawn: fixture.spawn,
    closeBlock: async () => {
      closeBlockCalls += 1
    },
    onFinal: () => {
      finals += 1
    },
    onWarn: (message) => {
      warnings.push(message)
    },
    restartDelaysMs: options.restartDelaysMs ?? [20, 40],
  })
  const chunks: string[] = []
  const drained = (async () => {
    for await (const chunk of handle.output) chunks.push(chunk)
  })()
  return {
    handle,
    fifo,
    chunks,
    drained,
    warnings,
    order,
    finals: () => finals,
    closeBlockCalls: () => closeBlockCalls,
  }
}

const say = (handle: RexBridgeHandle, payload: Record<string, unknown>): Promise<void> => handle.write(JSON.stringify(payload) + '\n')

describe('rex 桥接帧读取', () => {
  it('内容帧跨 chunk 重组（含被切开的 UTF-8）；JSON 行是事件；空行跳过；非 JSON 记为 unknown', () => {
    const reader = new BridgeFrameReader()
    const content = '第一行\r\nsecond\u001b[2;7H'
    const head = JSON.stringify({ type: 'frame', cols: 80, rows: 24, cpu: 0.1, bytes: 1 })
    const payload = 'F ' + Buffer.byteLength(head) + ' ' + Buffer.byteLength(content) + '\n' + head + '\n' + content
      + '\n{"type":"exited","exit_code":7}\n\nnot json\n{"type":"closed","by":"remote"}\n'
    const events: RexBridgeEvent[] = []
    for (const byte of Buffer.from(payload, 'utf8')) events.push(...reader.push(Buffer.from([byte])))
    expect(events.map((event) => event.type)).toEqual(['frame', 'exited', 'unknown', 'closed'])
    expect(events[0]?.content).toBe(content)
    expect(events[0]?.cols).toBe(80)
    expect(events[1]?.exit_code).toBe(7)
    expect(events[2]?.line).toBe('not json')
    expect(events[3]?.by).toBe('remote')
  })

  it('帧头不是数字时直接报错，不把坏数据当成画面', () => {
    const reader = new BridgeFrameReader()
    expect(() => reader.push(Buffer.from('F not-a-number 4\n'))).toThrow('rex 桥接帧头无效')
  })
})

describe('rex 桥接句柄：假桥接进程 + 真命名管道', () => {
  it('就绪、首帧整屏重放、输入经管道送达、几何回调先于补丁、内容变化走增量', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture)
    expect(await rig.handle.ready).toEqual({ blockId: 'block:1', created: true, cols: 80, rows: 24 })
    await waitFor(() => rig.chunks.length === 1, '首帧')
    expect(rig.chunks[0]?.startsWith('\u001bc')).toBe(true)
    expect(rig.chunks[0]).toContain('fake rex block')

    await say(rig.handle, { op: 'write', data: 'ls\r' })
    await waitFor(() => fixture.log().some((entry) => entry.op === 'write' && entry.data === 'ls\r'), '输入送达桥接')

    const geometries: string[] = []
    rig.handle.setListener({
      geometry: (cols, rows) => {
        geometries.push(cols + 'x' + rows + '@' + String(rig.chunks.length))
      },
    })
    await say(rig.handle, { op: 'resize', cols: 100, rows: 30 })
    await waitFor(() => rig.chunks.length >= 2, 'resize 后的帧')
    // 几何先到（当时只有 1 个补丁），随后才是按新几何生成的整屏重放。
    expect(geometries).toEqual(['80x24@1', '100x30@1'])
    expect(rig.chunks[1]?.startsWith('\u001bc')).toBe(true)

    await say(rig.handle, { op: 'say', text: 'hello over pipe' })
    await waitFor(() => rig.chunks.some((chunk) => chunk.includes('hello over pipe')), '增量补丁')
    expect(rig.chunks[2]?.startsWith('\u001b[0m\u001b[r')).toBe(true)

    await say(rig.handle, { op: 'splitframe', text: 'split frame ok' })
    await waitFor(() => rig.chunks.some((chunk) => chunk.includes('split frame ok')), '跨 chunk 的帧')

    await say(rig.handle, { op: 'garbage' })
    await waitFor(() => rig.warnings.includes('rex 桥接（test）：just a warning'), '非 JSON 行被忽略，其后的 warn 仍被解析')
  }, 20_000)

  it('Agent 自己退出：done 带退出码、最终画面先刷出、Rex 里的页签随即由桥接关闭', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture)
    await rig.handle.ready
    await say(rig.handle, { op: 'exit', code: 7 })
    expect(await rig.handle.done).toEqual({ exitCode: 7 })
    await rig.drained
    expect(rig.handle.running).toBe(false)
    expect(rig.chunks.at(-1)).toContain('final output')
    // keep-open 的块由桥接在 exited 之后关掉：Rex 里不留空页签，宿主不必按标签兜底。
    await waitFor(() => fixture.readState().blocks.length === 0, '页签被关闭')
    expect(rig.closeBlockCalls()).toBe(0)
    await rig.handle.release?.()
    expect(rig.closeBlockCalls()).toBe(0)
    await waitFor(() => rig.finals() === 1, '收尾')
  }, 20_000)

  it('Agent 退出后桥接没关成页签（closed / remote）：宿主按标签补关，不重连', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture, { restartDelaysMs: [30] })
    await rig.handle.ready
    await say(rig.handle, { op: 'exit', code: 7, keep: true })
    expect(await rig.handle.done).toEqual({ exitCode: 7 })
    await waitFor(() => rig.closeBlockCalls() === 1, '按标签兜底关块')
    await waitFor(() => rig.finals() === 1, '收尾')
    expect(rig.warnings.some((item) => item.includes('rex 桥接（exit-close）：block still present after close'))).toBe(true)
    await sleep(150)
    expect(fixture.spawnCalls).toHaveLength(1)
  }, 20_000)

  it('Agent 退出后桥接在关页签前崩了：宿主按标签补关，不重连', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture, { restartDelaysMs: [30] })
    await rig.handle.ready
    await say(rig.handle, { op: 'exit', code: 7, crash: true })
    expect(await rig.handle.done).toEqual({ exitCode: 7 })
    await waitFor(() => rig.closeBlockCalls() === 1, '按标签兜底关块')
    await waitFor(() => rig.finals() === 1, '收尾')
    await sleep(150)
    expect(fixture.spawnCalls).toHaveLength(1)
  }, 20_000)

  it('用户在 Rex 里关掉了块：done 结束、不带退出码、不兜底', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture)
    await rig.handle.ready
    await say(rig.handle, { op: 'remote-close' })
    expect(await rig.handle.done).toEqual({})
    expect(rig.handle.running).toBe(false)
    expect(rig.closeBlockCalls()).toBe(0)
    expect(fixture.readState().blocks).toEqual([])
  }, 20_000)

  it('桥接崩溃后按退避重连：只认已知块、绝不新建窗口；同一根管道始终只有一只 cat', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture, { restartDelaysMs: [30] })
    await rig.handle.ready
    await waitFor(() => fixture.log().filter((entry) => entry.event === 'cat').length === 1, '第一只 cat')
    await say(rig.handle, { op: 'crash' })
    await waitFor(() => fixture.spawnCalls.length === 2, '重连')
    expect(rig.warnings.some((item) => item.includes('rex 桥接异常退出（code=9') && item.includes('30ms 后重连'))).toBe(true)
    // 重连的配置里只有 session / block / fifo：没有 create、没有 find。
    const reconnect = fixture.spawnCalls[1]
    expect(reconnect?.args).toEqual(['--autostart=false', 'do', '-s', 'session:test', '-e', REX_BRIDGE_LUA])
    expect(Object.keys(reconnect?.config ?? {}).sort()).toEqual(['block', 'fifo', 'session'])
    expect(reconnect?.config.block).toBe('block:1')
    await waitFor(() => fixture.log().filter((entry) => entry.event === 'cat').length === 2, '第二只 cat')
    await waitFor(async () => (await fixture.catCount(rig.fifo)) === 1, '老 cat 读到 EOF 退出')
    await waitFor(() => rig.chunks.filter((chunk) => chunk.startsWith('\u001bc')).length === 2, '重连后的整屏重放')
    await say(rig.handle, { op: 'say', text: 'after restart' })
    await waitFor(() => rig.chunks.some((chunk) => chunk.includes('after restart')), '重连后的增量')
    rig.handle.detach()
    await rig.drained
    await waitFor(async () => (await fixture.catCount(rig.fifo)) === 0, 'detach 后 cat 退出')
    await waitFor(() => rig.finals() === 1 && !existsSync(rig.fifo), '收尾并删除管道')
  }, 20_000)

  it('detach（reload）：只杀桥接、块保留、不调兜底关块，cat 退出，管道删除', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture)
    await rig.handle.ready
    await waitFor(async () => (await fixture.catCount(rig.fifo)) === 1, 'cat 起来')
    rig.handle.detach()
    expect(await rig.handle.done).toEqual({})
    await rig.drained
    expect(rig.closeBlockCalls()).toBe(0)
    expect(fixture.readState().blocks.map((item) => item.block_id)).toEqual(['block:1'])
    await waitFor(async () => (await fixture.catCount(rig.fifo)) === 0, 'cat 退出')
    await waitFor(() => rig.finals() === 1 && !existsSync(rig.fifo), '收尾并删除管道')
  }, 20_000)

  it('terminate（Agent 还在跑时关闭终端）：让桥接自己关块，不兜底', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture)
    await rig.handle.ready
    await rig.handle.terminate()
    expect(await rig.handle.done).toEqual({})
    expect(rig.closeBlockCalls()).toBe(0)
    await waitFor(() => fixture.readState().blocks.length === 0, '块被关闭')
    await waitFor(() => rig.finals() === 1, '收尾')
  }, 20_000)

  it('桥接已经不在（重连等待中）时 terminate：按标签兜底关块，不再重连', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture, { restartDelaysMs: [400] })
    await rig.handle.ready
    await say(rig.handle, { op: 'crash' })
    await waitFor(() => rig.warnings.some((item) => item.includes('后重连')), '进入重连等待')
    await rig.handle.terminate()
    expect(rig.closeBlockCalls()).toBe(1)
    expect(await rig.handle.done).toEqual({})
    await sleep(500)
    expect(fixture.spawnCalls).toHaveLength(1)
  }, 20_000)

  it('附着到已经退出的块：立刻拿到退出码与最终画面', async () => {
    const fixture = await FakeRex.create()
    fixture.state = { ...fixture.state, blocks: [{ block_id: 'block:7', label: 'DSH · Unit · 0123456789', exited: true, exit_code: 7 }] }
    const rig = await openRig(fixture)
    expect(await rig.handle.ready).toEqual({ blockId: 'block:7', created: false, cols: 80, rows: 24 })
    expect(await rig.handle.done).toEqual({ exitCode: 7 })
    await rig.drained
    expect(rig.chunks.join('')).toContain('fake rex block')
    // 已退出的页签同样关掉，Rex 里不留空窗口。
    await waitFor(() => fixture.readState().blocks.length === 0, '已退出的页签被关闭')
    expect(rig.closeBlockCalls()).toBe(0)
  }, 20_000)

  it('块不存在又不能新建：就绪前就失败，错误指出在哪一步', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture, { noCreate: true, label: 'DSH · Missing · 0000000000' })
    await expect(rig.handle.ready).rejects.toThrow('rex 桥接启动失败（find）：terminal block not found')
    await expect(rig.handle.done).rejects.toThrow('rex 桥接启动失败（find）')
  }, 20_000)

  it('帧头损坏：判定桥接失败，done 拒绝', async () => {
    const fixture = await FakeRex.create()
    const rig = await openRig(fixture)
    await rig.handle.ready
    await say(rig.handle, { op: 'badframe' })
    await expect(rig.handle.done).rejects.toThrow('rex 桥接帧头无效')
  }, 20_000)

  it('输入还没接通就被销毁：等桥接退干净后放走卡在 open 的 cat，不留孤儿进程', async () => {
    const fixture = await FakeRex.create({ ZN_FAKE_REX_LATE_CAT: '600', ZN_FAKE_REX_STUBBORN: '1' })
    const rig = await openRig(fixture)
    await rig.handle.ready
    rig.handle.detach()
    await rig.drained
    await rig.handle.settled
    // 桥接不听 SIGTERM（1s 后被 SIGKILL），它 600ms 时起的那只 cat 卡在 open 上等写端：
    // 收尾先等桥接确实退掉，再开关一次写端把它放走，最后才删管道。
    expect(fixture.log().some((entry) => entry.event === 'cat')).toBe(true)
    expect(await fixture.catCount(rig.fifo)).toBe(0)
    expect(rig.finals()).toBe(1)
    expect(existsSync(rig.fifo)).toBe(false)
  }, 20_000)
})

describe('rex 后端：探测、会话映射、块标签、兜底关块', () => {
  it('open：确认是 rex → 确认 server 在跑 → 按 cwd 找会话（没有就新建）→ 起桥接 → 等就绪', async () => {
    const fixture = await FakeRex.create()
    const backend = fixture.backend()
    const opened = await backend.open(SPEC)
    expect(fixture.execCalls.map((args) => args.slice(1).join(' '))).toEqual([
      'version',
      'ls --json',
      'do -e ' + REX_SCOUT_LUA,
      'new fake-work --cwd /tmp/fake-work --json',
    ])
    expect(opened.detail).toBe('rex · session fake-work · block block:1 · 新建会话')
    expect(fixture.spawnCalls[0]?.args).toEqual(['--autostart=false', 'do', '-s', 'session:1', '-e', REX_BRIDGE_LUA])
    const create = fixture.spawnCalls[0]?.config.create
    // 块标签就是 DSH 身份：reload 后靠它找回自己的块，也只关自己的。
    expect(create?.label).toBe(OWNED_LABEL)
    expect(create?.window_label).toBe(OWNED_LABEL)
    expect(create?.replace).toBe(false)
    expect(create?.options).toEqual({
      command: SPEC.argv,
      cwd: SPEC.cwd,
      env: SPEC.env,
      login: false,
      size: { columns: 100, rows: 30 },
      exit: { on_completion: false },
    })
    const handle = opened.handle as RexBridgeHandle
    expect(await handle.ready).toEqual({ blockId: 'block:1', created: true, cols: 100, rows: 30 })
    const iterator = handle.output?.[Symbol.asyncIterator]()
    expect((await iterator?.next())?.value).toMatch(/^\u001bc/)
    handle.detach()
    await handle.done
    await handle.settled
  }, 20_000)

  it('同一个 cwd 复用会话与块（reload 后找回历史）；reuse:false 才替换旧块', async () => {
    const fixture = await FakeRex.create()
    const backend = fixture.backend()
    const first = await backend.open(SPEC)
    ;(first.handle as RexBridgeHandle).detach()
    await first.handle.done
    await (first.handle as RexBridgeHandle).settled
    const again = await backend.open(SPEC)
    // 版本探测只做一次；会话已存在，不再 new。
    expect(fixture.execCalls.slice(4).map((args) => args[1])).toEqual(['ls', 'do'])
    expect(again.detail).toBe('rex · session fake-work · block block:1')
    const handle = again.handle as RexBridgeHandle
    // 重新附着拿到的是块的实际尺寸（上一次打开时的 100×30），不是这次的默认值。
    expect(await handle.ready).toEqual({ blockId: 'block:1', created: false, cols: 100, rows: 30 })
    handle.detach()
    await handle.done
    await handle.settled
    const replaced = await backend.open({ ...SPEC, reuse: false })
    expect(replaced.detail).toBe('rex · session fake-work · block block:2')
    expect(fixture.spawnCalls[2]?.config.create?.replace).toBe(true)
    await backend.dispose()
  }, 20_000)

  it('不可用时的错误要说清楚下一步：server 没开 / 不是 rex / 找不到命令', async () => {
    const down = await FakeRex.create()
    down.state = { ...down.state, serverDown: true }
    await expect(down.backend().open(SPEC)).rejects.toThrow('Rex server 未运行（请先打开 Rex 应用）')
    const wrong = await FakeRex.create()
    wrong.state = { ...wrong.state, version: 'zsh 5.9 (x86_64-apple-darwin24.0)' }
    await expect(wrong.backend().open(SPEC)).rejects.toThrow('未检测到可用的 rex CLI：版本输出不像 rex')
    const missing = new RexTerminalBackend({ executable: '/nonexistent/bin/rex' })
    await expect(missing.open(SPEC)).rejects.toThrow(
      '未检测到可用的 rex CLI：未找到 rex 命令（请先安装 Rex：https://www.superlogical.com/rex，或用 ZN_AGENT_REX_BIN 指定可执行文件）',
    )
  }, 20_000)

  it('closeOwned：reload 后按稳定标签关块，只扫描不创建；没有就返回 false', async () => {
    const fixture = await FakeRex.create()
    const backend = fixture.backend()
    const opened = await backend.open(SPEC)
    // reload：句柄断开，后端实例还活着，closeOwned 仍可用。
    ;(opened.handle as RexBridgeHandle).detach()
    await (opened.handle as RexBridgeHandle).settled
    const before = fixture.execCalls.length
    expect(await backend.closeOwned(SPEC.id)).toBe(true)
    expect(fixture.readState().blocks).toEqual([])
    expect(fixture.execCalls.slice(before).map((args) => args[1])).toEqual(['ls', 'do'])
    expect(await backend.closeOwned(SPEC.id)).toBe(false)
    expect(fixture.spawnCalls).toHaveLength(1)
  }, 20_000)

  it('dispose：只断开镜像，块保留；之后不再接活', async () => {
    const fixture = await FakeRex.create()
    const backend = fixture.backend()
    const opened = await backend.open(SPEC)
    const handle = opened.handle as RexBridgeHandle
    await backend.dispose()
    expect(await handle.done).toEqual({})
    expect(fixture.readState().blocks.map((item) => item.block_id)).toEqual(['block:1'])
    await expect(backend.open(SPEC)).rejects.toThrow('rex 后端已关闭')
    expect(await backend.closeOwned(SPEC.id)).toBe(false)
  }, 20_000)

  it('桥接起不来：open 失败、不留句柄、临时管道目录被清掉', async () => {
    const fixture = await FakeRex.create({ ZN_FAKE_REX_FAIL: '1' })
    const backend = fixture.backend()
    await expect(backend.open(SPEC)).rejects.toThrow('rex 桥接启动失败（attach）：session not found')
    const fifo = fixture.spawnCalls[0]?.config.fifo ?? ''
    expect(fifo).not.toBe('')
    // 桥接一起来就失败：收尾等它退掉后把临时目录删干净。
    await waitFor(() => !existsSync(join(fifo, '..')), '临时目录删除')
  }, 20_000)

  it('同一个 cwd 并发打开只建一个会话；每个块挂各自的 DSH 身份标签', async () => {
    const fixture = await FakeRex.create()
    const backend = fixture.backend()
    await Promise.all([
      backend.open(SPEC),
      backend.open({ ...SPEC, id: 'session-2:qoder', displayName: 'Gemini CLI' }),
    ])
    expect(fixture.readState().sessions).toHaveLength(1)
    expect(fixture.readState().blocks.map((item) => item.label).sort()).toEqual(
      [OWNED_LABEL, 'DSH · Gemini CLI · ' + herdrTerminalTabSuffix('session-2:qoder')].sort(),
    )
    await backend.dispose()
  }, 20_000)
})

const LAUNCH = { id: 'session-ctl:qoder', agentId: 'qoder', displayName: 'Qoder', command: 'qoder', cwd: '/tmp', mode: 'attach' } as const

function makeContext(spawnTerminal = vi.fn()): { spawnTerminal: unknown } {
  return { spawnTerminal }
}

function fakePtyHandle(): TerminalHandle {
  return {
    output: (async function* () {})(),
    write: vi.fn(async () => {}),
    resize: vi.fn(async () => {}),
    done: Promise.resolve(undefined),
    terminate: vi.fn(async () => {}),
  }
}

/** 外部后端（rex）的句柄替身：几何回调、推输出、结束，都由测试控制。 */
function externalHandle() {
  let listener: TerminalHandleListener | undefined
  let wake: (() => void) | null = null
  let ended = false
  let finish: (value: { exitCode?: number } | void) => void = () => {}
  const pending: string[] = []
  const output = (async function* (): AsyncIterable<string> {
    for (;;) {
      while (pending.length > 0) yield pending.shift() ?? ''
      if (ended) return
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  })()
  const resize = vi.fn(async () => {})
  const handle: TerminalHandle = {
    output,
    write: vi.fn(async () => {}),
    resize,
    done: new Promise<{ exitCode?: number } | void>((resolve) => {
      finish = resolve
    }),
    running: true,
    detach: vi.fn(),
    terminate: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    setListener: (next) => {
      listener = next
    },
  }
  return {
    handle,
    resize,
    push: (text: string) => {
      pending.push(text)
      wake?.()
      wake = null
    },
    geometry: (cols: number, rows: number) => {
      listener?.geometry(cols, rows)
    },
    exit: (code?: number) => {
      ended = true
      wake?.()
      wake = null
      finish(code === undefined ? undefined : { exitCode: code })
    },
  }
}

function rexBackend(handle: TerminalHandle, detail = 'rex · session demo · block block:1') {
  return {
    name: 'rex',
    open: vi.fn(async () => ({ handle, detail })),
    closeOwned: vi.fn(async () => true),
    // 真实后端在自己 dispose 时 detach 名下全部句柄（块保留）。
    dispose: vi.fn(async () => {
      await handle.detach?.()
    }),
  } as unknown as TerminalBackend & { open: Mock; closeOwned: Mock; dispose: Mock }
}

function fakeSse() {
  const frames: string[] = []
  const res = {
    write: (payload: string) => {
      frames.push(payload)
      return true
    },
    once: () => undefined,
    off: () => undefined,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
  }
  const parsed = (): Array<Record<string, unknown>> =>
    frames.map((frame) => JSON.parse(frame.slice(frame.indexOf('data: ') + 6).trim()) as Record<string, unknown>)
  return { res, frames, parsed }
}

describe('控制器：rex → herdr → 内置 PTY', () => {
  it('按顺序尝试，全部不可用才回落内置 PTY，并把每个后端的原因写进说明', async () => {
    const spawnTerminal = vi.fn(() => fakePtyHandle())
    const rex: TerminalBackend = {
      name: 'rex',
      open: vi.fn(async () => {
        throw new Error('no rex')
      }),
      dispose: vi.fn(async () => {}),
    }
    const herdr: TerminalBackend = {
      name: 'herdr',
      open: vi.fn(async () => {
        throw new Error('no herdr')
      }),
      dispose: vi.fn(async () => {}),
    }
    const diagnostics: string[] = []
    const controller = new CliTerminalController(makeContext(spawnTerminal) as never, () => '/tmp', [rex, herdr], (message) => {
      diagnostics.push(message)
    })
    const managed = await controller.openTerminal({ ...LAUNCH })
    expect(managed.status).toMatchObject({
      backend: 'pty',
      backendNote: 'rex 不可用：no rex；herdr 不可用：no herdr，已回落内置 PTY',
    })
    expect(rex.open).toHaveBeenCalledTimes(1)
    expect(herdr.open).toHaveBeenCalledTimes(1)
    expect(spawnTerminal).toHaveBeenCalledTimes(1)
    expect(diagnostics).toEqual(['rex 后端不可用：no rex', 'herdr 后端不可用：no herdr'])
    await controller.dispose()
  })

  it('rex 可用就不碰 herdr；后端拿到完整启动参数，并知道宿主屏幕是不是真终端', async () => {
    const external = externalHandle()
    const rex = rexBackend(external.handle)
    const herdr: TerminalBackend = { name: 'herdr', open: vi.fn(), dispose: vi.fn(async () => {}) }
    const controller = new CliTerminalController(makeContext() as never, () => '/tmp', [rex, herdr])
    const managed = await controller.openTerminal({ ...LAUNCH })
    expect(managed.status).toMatchObject({
      backend: 'rex',
      backendNote: 'rex · session demo · block block:1',
      state: 'running',
    })
    expect(herdr.open).not.toHaveBeenCalled()
    const launch = rex.open.mock.calls[0]?.[0] as TerminalBackendLaunch
    expect(launch).toMatchObject({
      id: LAUNCH.id,
      displayName: 'Qoder',
      argv: ['/bin/zsh', '-il', '-c', 'qoder'],
      cwd: '/tmp',
      env: expect.objectContaining({ TERM: 'xterm-256color' }),
    })
    expect(typeof launch.incremental).toBe('boolean')
    await controller.dispose()
  })

  it('远端几何：回调到达就改屏幕尺寸并广播 geometry 帧；带回调的句柄 resize 时不抢着改状态', async () => {
    const external = externalHandle()
    const controller = new CliTerminalController(makeContext() as never, () => '/tmp', [rexBackend(external.handle)])
    const managed = await controller.openTerminal({ ...LAUNCH, cols: 100, rows: 30 })
    const sse = fakeSse()
    await managed.attachSse(sse.res as never)
    await managed.resize(200, 50)
    await waitFor(() => external.resize.mock.calls.length === 1, 'resize 送达句柄')
    // 对面还没确认：状态里的尺寸不动，等 geometry 回调。
    expect([managed.status.cols, managed.status.rows]).toEqual([100, 30])
    external.geometry(120, 40)
    await waitFor(() => sse.parsed().some((frame) => frame.type === 'geometry'), 'geometry 帧')
    expect(sse.parsed().find((frame) => frame.type === 'geometry')).toMatchObject({ type: 'geometry', cols: 120, rows: 40 })
    expect([managed.status.cols, managed.status.rows]).toEqual([120, 40])
    external.geometry(120, 40)
    await sleep(30)
    expect(sse.parsed().filter((frame) => frame.type === 'geometry')).toHaveLength(1)
    await controller.dispose()
  })

  it('Agent 退出后记录已离开注册表时再关闭终端：走稳定标签的 closeOwned 兜底，不 terminate', async () => {
    const external = externalHandle()
    const rex = rexBackend(external.handle)
    const controller = new CliTerminalController(makeContext() as never, () => '/tmp', [rex])
    const managed = await controller.openTerminal({ ...LAUNCH })
    external.push('bye\r\n')
    external.exit(7)
    await waitFor(() => managed.status.state === 'exited', '退出')
    expect(managed.status.exitCode).toBe(7)
    expect(await controller.close(LAUNCH.id)).toBe(true)
    expect(rex.closeOwned).toHaveBeenCalledWith(LAUNCH.id)
    expect(external.handle.terminate).not.toHaveBeenCalled()
    expect(external.handle.release).not.toHaveBeenCalled()
  })

  it('进程已退出但记录还在时 close：release 回收块，不 terminate', async () => {
    const external = externalHandle()
    const controller = new CliTerminalController(makeContext() as never, () => '/tmp', [rexBackend(external.handle)])
    const managed = await controller.openTerminal({ ...LAUNCH })
    external.exit(0)
    await waitFor(() => managed.status.state === 'exited', '退出')
    expect(managed.status.exitCode).toBe(0)
    await managed.close()
    expect(external.handle.release).toHaveBeenCalledTimes(1)
    expect(external.handle.terminate).not.toHaveBeenCalled()
  })

  it('销毁控制器（reload）只 detach：不 terminate、不 closeOwned，块留给下次 attach', async () => {
    const external = externalHandle()
    const rex = rexBackend(external.handle)
    const controller = new CliTerminalController(makeContext() as never, () => '/tmp', [rex])
    await controller.openTerminal({ ...LAUNCH })
    await controller.dispose()
    expect(external.handle.detach).toHaveBeenCalledTimes(1)
    expect(external.handle.terminate).not.toHaveBeenCalled()
    expect(rex.closeOwned).not.toHaveBeenCalled()
    expect(rex.dispose).toHaveBeenCalledTimes(1)
  })
})
