import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: mocks.execFile, spawn: mocks.spawn }
})

import { HerdrTerminalBackend, herdrTerminalTabLabel, isHerdrTerminalTabOwnedBy } from '../src/acp/herdr-terminal.ts'

type Reply = (error: Error | null, stdout?: string, stderr?: string) => void

function jsonResult(result: unknown): string {
  return JSON.stringify({ result })
}

function routeCommands(routes: Record<string, { stdout?: string; error?: Error }>) {
  mocks.execFile.mockImplementation((...args: unknown[]) => {
    const argv = args[1] as string[]
    const callback = args[args.length - 1] as Reply
    const route = routes[argv.join(' ')]
    queueMicrotask(() => {
      if (route?.error !== undefined) callback(route.error)
      else if (route !== undefined) callback(null, route.stdout ?? '', '')
      else callback(new Error('unexpected herdr command: ' + argv.join(' ')))
    })
  })
}

function fakeServerChild() {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
  stderr.setEncoding = vi.fn()
  child.stderr = stderr
  child.exitCode = null
  child.killed = false
  child.unref = vi.fn()
  child.kill = vi.fn()
  return child
}

function fakeControlChild() {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
  stdout.setEncoding = vi.fn()
  stderr.setEncoding = vi.fn()
  const stdin = new EventEmitter() as EventEmitter & {
    destroyed: boolean
    write: ReturnType<typeof vi.fn>
  }
  stdin.destroyed = false
  stdin.write = vi.fn((_chunk: string, _encoding: string, callback: () => void) => { callback() })
  child.stdout = stdout
  child.stderr = stderr
  child.stdin = stdin
  child.exitCode = null
  child.killed = false
  child.kill = vi.fn(() => {
    child.killed = true
    queueMicrotask(() => { child.emit('close', 0, null) })
  })
  return { child, stdout, stdin }
}

const launch = {
  id: 'session-test:qoder',
  displayName: 'Qoder',
  argv: ['/bin/zsh'],
  cwd: '/tmp',
  cols: 80,
  rows: 24,
  env: {},
  reuse: false,
}

beforeEach(() => {
  mocks.execFile.mockReset()
  mocks.spawn.mockReset()
})

describe('herdr ownership and shared server lifecycle', () => {
  it('stable DSH tab matching uses the terminal id, not a mutable display name', () => {
    const label = herdrTerminalTabLabel(launch.id, 'Old Qoder name')
    expect(isHerdrTerminalTabOwnedBy(launch.id, label)).toBe(true)
    expect(isHerdrTerminalTabOwnedBy(launch.id, herdrTerminalTabLabel(launch.id, 'Renamed'))).toBe(true)
    expect(isHerdrTerminalTabOwnedBy(launch.id, herdrTerminalTabLabel('another-terminal', 'Qoder'))).toBe(false)
    expect(isHerdrTerminalTabOwnedBy(launch.id, 'User terminal')).toBe(false)
  })

  it('a new workspace retains its shell root and launches Agent in a separate owned tab', async () => {
    const ownLabel = herdrTerminalTabLabel(launch.id, launch.displayName)
    routeCommands({
      '--version': { stdout: 'herdr 0.9.5' },
      'status': { stdout: 'status: running' },
      'workspace list': { stdout: jsonResult({ workspaces: [] }) },
      'workspace create --cwd /tmp --label tmp --no-focus': {
        stdout: jsonResult({
          workspace: { workspace_id: 'w1', label: 'tmp' },
          root_pane: { workspace_id: 'w1', tab_id: 'w1:t1', pane_id: 'w1:p1' },
        }),
      },
      ['tab create --workspace w1 --cwd /tmp --label ' + ownLabel + ' --no-focus --env ZN_TEST=agent-only']: {
        stdout: jsonResult({ root_pane: { workspace_id: 'w1', tab_id: 'w1:t2', pane_id: 'w1:p2' } }),
      },
      'pane close w1:p2': { stdout: jsonResult({ closed: true }) },
    })
    const control = fakeControlChild()
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => {
        control.stdout.emit('data', JSON.stringify({
          type: 'terminal.frame', seq: 1, full: true, width: 80, height: 24, encoding: 'ansi', bytes: '',
        }) + '\n')
      })
      return control.child
    })
    const backend = new HerdrTerminalBackend({ executable: 'herdr' })
    const opened = await backend.open({ ...launch, env: { ZN_TEST: 'agent-only' } })
    expect(opened.detail).toContain('pane w1:p2')
    const commands = mocks.execFile.mock.calls.map((call) => (call[1] as string[]).join(' '))
    expect(commands.indexOf('workspace create --cwd /tmp --label tmp --no-focus')).toBeLessThan(
      commands.indexOf('tab create --workspace w1 --cwd /tmp --label ' + ownLabel + ' --no-focus --env ZN_TEST=agent-only'),
    )
    expect(commands.some((command) => command.startsWith('tab rename '))).toBe(false)
    expect((mocks.spawn.mock.calls[0]?.[1] as string[]).join(' ')).toContain('terminal session control w1:p2')
    const execFrame = JSON.parse(control.stdin.write.mock.calls.map((call) => String(call[0])).join('').trim()) as { bytes: string }
    expect(Buffer.from(execFrame.bytes, 'base64').toString('utf8')).toContain("exec '/bin/zsh'")

    await opened.handle.terminate?.()
    await opened.handle.done
    const commandsAfterClose = mocks.execFile.mock.calls.map((call) => (call[1] as string[]).join(' '))
    expect(commandsAfterClose).not.toContain('pane close w1:p1')
    expect(commandsAfterClose).toContain('pane close w1:p2')
    await backend.dispose()
  })

  it('default startup timeout never kills the shared server child', async () => {
    const child = fakeServerChild()
    routeCommands({
      '--version': { stdout: 'herdr 0.9.5' },
      'status': { stdout: 'status: stopped' },
    })
    mocks.spawn.mockReturnValue(child)
    const backend = new HerdrTerminalBackend({ executable: 'herdr', startupTimeoutMs: 0 })
    await expect(backend.open(launch)).rejects.toThrow('herdr server 启动超时')
    expect(child.kill).not.toHaveBeenCalled()
    await backend.dispose()
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('named isolated startup timeout still cleans up its own failed child', async () => {
    const child = fakeServerChild()
    routeCommands({
      '--session isolated --version': { stdout: 'herdr 0.9.5' },
      '--session isolated status': { stdout: 'status: stopped' },
    })
    mocks.spawn.mockReturnValue(child)
    const backend = new HerdrTerminalBackend({ executable: 'herdr', session: 'isolated', startupTimeoutMs: 0 })
    await expect(backend.open(launch)).rejects.toThrow('herdr server 启动超时')
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    await backend.dispose()
  })

  it('closeOwned closes only the stable DSH pane and never creates anything', async () => {
    const ownLabel = herdrTerminalTabLabel(launch.id, 'Name before reload')
    routeCommands({
      '--version': { stdout: 'herdr 0.9.5' },
      'status': { stdout: 'status: running' },
      'workspace list': { stdout: jsonResult({ workspaces: [{ workspace_id: 'w1', label: 'project' }, { workspace_id: 'w2', label: 'other' }] }) },
      'tab list --workspace w1': { stdout: jsonResult({ tabs: [{ tab_id: 'w1:t1', label: 'User tab' }, { tab_id: 'w1:t2', label: ownLabel }] }) },
      'tab list --workspace w2': { stdout: jsonResult({ tabs: [{ tab_id: 'w2:t1', label: herdrTerminalTabLabel('someone-else', 'Qoder') }] }) },
      'pane list --workspace w1': { stdout: jsonResult({ panes: [{ pane_id: 'w1:p1', tab_id: 'w1:t1' }, { pane_id: 'w1:p2', tab_id: 'w1:t2' }] }) },
      'pane close w1:p2': { stdout: jsonResult({ closed: true }) },
    })
    const backend = new HerdrTerminalBackend({ executable: 'herdr' })
    await expect(backend.closeOwned(launch.id)).resolves.toBe(true)
    const commands = mocks.execFile.mock.calls.map((call) => (call[1] as string[]).join(' '))
    expect(commands).toContain('pane close w1:p2')
    expect(commands).not.toContain('pane close w1:p1')
    expect(commands.some((command) => command.includes('workspace create') || command.includes('tab create'))).toBe(false)
    expect(mocks.spawn).not.toHaveBeenCalled()
    await backend.dispose()
  })

  it('closeOwned with an unavailable server is a read-only miss', async () => {
    routeCommands({
      '--version': { stdout: 'herdr 0.9.5' },
      'status': { stdout: 'status: stopped' },
    })
    const backend = new HerdrTerminalBackend({ executable: 'herdr' })
    await expect(backend.closeOwned(launch.id)).resolves.toBe(false)
    expect(mocks.spawn).not.toHaveBeenCalled()
    const commands = mocks.execFile.mock.calls.map((call) => (call[1] as string[]).join(' '))
    expect(commands).toEqual(['--version', 'status'])
    await backend.dispose()
  })
})
