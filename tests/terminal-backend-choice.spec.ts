import { describe, expect, it, vi } from 'vitest'
import { CliTerminalController } from '../src/acp/cli-terminal.ts'
import type { TerminalBackend, TerminalBackendName, TerminalHandle } from '../src/acp/cli-terminal.ts'
import {
  DEFAULT_TERMINAL_BACKEND,
  readTerminalBackendChoice,
  resolveTerminalBackendChoice,
  TERMINAL_BACKEND_CHOICES,
} from '../src/shared/terminal-backend.ts'

/** 像一个收到 exit 就退出的 shell：close() 先写 `exit`，随后等 done；不结算就要白等 4 秒宽限。 */
function fakeHandle(): TerminalHandle {
  let finish: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  return {
    output: { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => {}) }) },
    write: async (data: string) => {
      if (data.includes('exit')) finish()
    },
    resize: async () => {},
    done,
    running: true,
    detach: vi.fn(),
    terminate: vi.fn(async () => {}),
  }
}

function fakeBackend(name: TerminalBackendName) {
  const open = vi.fn(async () => ({ handle: fakeHandle(), detail: `${name} session` }))
  const closeOwned = vi.fn(async (_id: string) => false)
  const dispose = vi.fn(async () => {})
  const backend: TerminalBackend = { name, open, closeOwned, dispose }
  return { backend, open, closeOwned, dispose }
}

type FakeBackend = ReturnType<typeof fakeBackend>

const BOTH = ['rex', 'herdr'] as const
type BackendName = (typeof BOTH)[number]

/**
 * 与 src/index.ts 同款的拼装：按「当前设置」给出候选清单，后端实例按需创建、每种只建一次；
 * 找回旧终端时问全部种类。
 */
function harness(setting: () => string, env?: string) {
  const created: Record<BackendName, number> = { rex: 0, herdr: 0 }
  const made: Partial<Record<BackendName, FakeBackend>> = {}
  const get = (name: BackendName): TerminalBackend => {
    const existing = made[name]
    if (existing) return existing.backend
    created[name] += 1
    const fresh = fakeBackend(name)
    made[name] = fresh
    return fresh.backend
  }
  const spawnTerminal = vi.fn(async () => fakeHandle())
  const source = (): readonly TerminalBackend[] => {
    const choice = resolveTerminalBackendChoice(setting(), env)
    return choice === 'auto' ? BOTH.map(get) : choice === 'rex' || choice === 'herdr' ? [get(choice)] : []
  }
  const owners = (): readonly TerminalBackend[] => BOTH.map(get)
  const controller = new CliTerminalController({ spawnTerminal } as never, () => '/tmp', source, () => {}, owners)
  return { controller, spawnTerminal, made, created, all: owners }
}

function launch(id: string) {
  return { id, agentId: 'qoder', displayName: 'Qoder', command: 'qoder', cwd: '/tmp' }
}

describe('resolveTerminalBackendChoice', () => {
  it('defaults to auto: Rex, then herdr, then the built-in PTY', () => {
    expect(DEFAULT_TERMINAL_BACKEND).toBe('auto')
    expect(TERMINAL_BACKEND_CHOICES).toEqual(['auto', 'rex', 'herdr', 'pty'])
    expect(resolveTerminalBackendChoice(undefined, undefined)).toBe('auto')
    expect(resolveTerminalBackendChoice('', '')).toBe('auto')
  })

  it('lets the settings page win over the environment variable', () => {
    expect(resolveTerminalBackendChoice('pty', 'rex')).toBe('pty')
    expect(resolveTerminalBackendChoice('herdr', 'rex')).toBe('herdr')
    expect(resolveTerminalBackendChoice('rex', 'herdr')).toBe('rex')
  })

  it('falls back to the environment variable while the settings page says auto', () => {
    expect(resolveTerminalBackendChoice('auto', 'herdr')).toBe('herdr')
    expect(resolveTerminalBackendChoice(undefined, 'pty')).toBe('pty')
    expect(resolveTerminalBackendChoice('auto', undefined)).toBe('auto')
  })

  it('normalizes whitespace and case', () => {
    expect(resolveTerminalBackendChoice(' Pty ', 'REX')).toBe('pty')
    expect(resolveTerminalBackendChoice('auto', ' Herdr ')).toBe('herdr')
  })

  it('ignores unknown values with a warning, without hiding a valid fallback', () => {
    const warn = vi.fn()
    expect(resolveTerminalBackendChoice('foo', 'bar', warn)).toBe('auto')
    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      '忽略未知的 终端后端设置=foo（可用：auto / rex / herdr / pty）',
      '忽略未知的 ZN_AGENT_TERMINAL_BACKEND=bar（可用：auto / rex / herdr / pty）',
    ])
    warn.mockClear()
    expect(resolveTerminalBackendChoice('foo', 'herdr', warn)).toBe('herdr')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('readTerminalBackendChoice', () => {
  it('reads accepted values quietly and treats anything unknown as auto', () => {
    expect(readTerminalBackendChoice('rex')).toBe('rex')
    expect(readTerminalBackendChoice(' PTY ')).toBe('pty')
    expect(readTerminalBackendChoice(undefined)).toBe('auto')
    expect(readTerminalBackendChoice('')).toBe('auto')
    expect(readTerminalBackendChoice('bogus')).toBe('auto')
    expect(readTerminalBackendChoice(42)).toBe('auto')
  })
})

describe('CliTerminalController with a settings-driven backend source', () => {
  it('asks the source on every open, so the next terminal follows the changed setting', async () => {
    let setting = 'auto'
    const h = harness(() => setting)
    const first = await h.controller.openTerminal({ ...launch('session:a'), mode: 'attach' })
    expect(first.status.backend).toBe('rex')
    const rex = h.made.rex as FakeBackend

    setting = 'herdr'
    const second = await h.controller.openTerminal({ ...launch('session:b'), mode: 'attach' })
    expect(second.status.backend).toBe('herdr')
    expect(rex.open).toHaveBeenCalledTimes(1)

    setting = 'pty'
    const third = await h.controller.openTerminal({ ...launch('session:c'), mode: 'attach' })
    expect(third.status.backend).toBe('pty')
    expect(h.spawnTerminal).toHaveBeenCalledTimes(1)
    expect(rex.open).toHaveBeenCalledTimes(1)
    expect((h.made.herdr as FakeBackend).open).toHaveBeenCalledTimes(1)

    setting = 'auto'
    rex.open.mockRejectedValueOnce(new Error('rex server is not running'))
    const fourth = await h.controller.openTerminal({ ...launch('session:d'), mode: 'attach' })
    expect(fourth.status.backend).toBe('herdr')

    await h.controller.dispose()
    expect(rex.dispose).toHaveBeenCalledTimes(1)
    expect((h.made.herdr as FakeBackend).dispose).toHaveBeenCalledTimes(1)
  })

  it('creates each backend lazily and once, and disposes only what it created', async () => {
    let setting = 'pty'
    const h = harness(() => setting)
    await h.controller.openTerminal({ ...launch('session:a'), mode: 'attach' })
    expect(h.created).toEqual({ rex: 0, herdr: 0 })

    setting = 'rex'
    await h.controller.openTerminal({ ...launch('session:b'), mode: 'attach' })
    setting = 'herdr'
    await h.controller.openTerminal({ ...launch('session:c'), mode: 'attach' })
    setting = 'auto'
    await h.controller.openTerminal({ ...launch('session:d'), mode: 'attach' })
    expect(h.created).toEqual({ rex: 1, herdr: 1 })

    const rex = h.made.rex as FakeBackend
    const herdr = h.made.herdr as FakeBackend
    expect(rex.open).toHaveBeenCalledTimes(2)
    expect(herdr.open).toHaveBeenCalledTimes(1)
    await h.controller.dispose()
    expect(rex.dispose).toHaveBeenCalledTimes(1)
    expect(herdr.dispose).toHaveBeenCalledTimes(1)
  })

  it('closes a reloaded terminal where it lives, even after the setting moved on', async () => {
    const h = harness(() => 'pty')
    h.all()
    const rex = h.made.rex as FakeBackend
    const herdr = h.made.herdr as FakeBackend
    herdr.closeOwned.mockResolvedValueOnce(true)
    expect(await h.controller.close('session:old')).toBe(true)
    expect(rex.closeOwned).toHaveBeenCalledWith('session:old')
    expect(herdr.closeOwned).toHaveBeenCalledWith('session:old')
    await h.controller.dispose()
    expect(rex.dispose).toHaveBeenCalledTimes(1)
    expect(herdr.dispose).toHaveBeenCalledTimes(1)
  })

  it('a fresh open closes the previous terminal in every backend that may hold it', async () => {
    const h = harness(() => 'pty')
    h.all()
    const herdr = h.made.herdr as FakeBackend
    herdr.closeOwned.mockResolvedValueOnce(true)
    const terminal = await h.controller.openTerminal({ ...launch('session:old'), mode: 'new' })
    expect(herdr.closeOwned).toHaveBeenCalledWith('session:old')
    expect(terminal.status.backend).toBe('pty')
    await h.controller.dispose()
  })
})
