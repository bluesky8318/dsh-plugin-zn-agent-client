import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { CliTerminalController } from '../src/acp/cli-terminal.ts'
import type { TerminalBackend, TerminalHandle } from '../src/acp/cli-terminal.ts'
import { HerdrControlHandle } from '../src/acp/herdr-terminal.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeHandle(): TerminalHandle {
  return {
    output: { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => {}) }) },
    write: async () => {},
    resize: async () => {},
    done: new Promise<void>(() => {}),
    running: true,
    detach: vi.fn(),
    terminate: vi.fn(async () => {}),
  }
}

function realHerdrHandle() {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
  stdout.setEncoding = vi.fn()
  stderr.setEncoding = vi.fn()
  child.stdout = stdout
  child.stderr = stderr
  child.kill = vi.fn()
  const closePane = vi.fn(async () => {})
  const handle = new HerdrControlHandle(child as unknown as ChildProcess, closePane, () => {})
  return { child, closePane, handle }
}

function makeContext(spawnTerminal = vi.fn()) {
  return { spawnTerminal }
}

const launch = {
  id: 'session-test:qoder',
  agentId: 'qoder',
  displayName: 'Qoder',
  command: 'qoder',
  cwd: '/tmp',
}

describe('CLI terminal reload lifecycle', () => {
  it('late herdr open after dispose only detaches, never registers or falls back', async () => {
    const opening = deferred<{ handle: TerminalHandle; detail: string }>()
    const started = deferred<void>()
    const spawnTerminal = vi.fn()
    const { child, closePane, handle } = realHerdrHandle()
    const backend: TerminalBackend = {
      name: 'herdr',
      open: vi.fn(() => { started.resolve(); return opening.promise }),
      dispose: vi.fn(async () => {}),
    }
    const controller = new CliTerminalController(makeContext(spawnTerminal) as never, () => '/tmp', backend)
    const pending = controller.openTerminal({ ...launch, mode: 'attach' })
    await started.promise
    await controller.dispose()
    opening.resolve({ handle, detail: 'late pane' })
    await expect(pending).rejects.toThrow('终端控制器已关闭')
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(closePane).not.toHaveBeenCalled()
    await handle.done
    expect(spawnTerminal).not.toHaveBeenCalled()
    expect(controller.listStatus()).toEqual({})
  })

  it('late PTY spawn after dispose is terminated and never registered', async () => {
    const spawning = deferred<TerminalHandle>()
    const started = deferred<void>()
    const handle = fakeHandle()
    const spawnTerminal = vi.fn(() => { started.resolve(); return spawning.promise })
    const controller = new CliTerminalController(makeContext(spawnTerminal) as never, () => '/tmp')
    const pending = controller.openTerminal({ ...launch, mode: 'attach' })
    await started.promise
    await controller.dispose()
    spawning.resolve(handle)
    await expect(pending).rejects.toThrow('终端控制器已关闭')
    expect(handle.terminate).toHaveBeenCalledTimes(1)
    expect(handle.detach).not.toHaveBeenCalled()
    expect(controller.listStatus()).toEqual({})
  })

  it('close after controller reload delegates to stable herdr ownership lookup', async () => {
    const backend: TerminalBackend = {
      name: 'herdr',
      open: vi.fn(),
      closeOwned: vi.fn(async () => true),
    }
    const reloaded = new CliTerminalController(makeContext() as never, () => '/tmp', backend)
    await expect(reloaded.close(launch.id)).resolves.toBe(true)
    expect(backend.closeOwned).toHaveBeenCalledWith(launch.id)
    expect(backend.open).not.toHaveBeenCalled()
    await reloaded.dispose()
  })

  it('fresh mode closes only the old owned pane before launching the replacement', async () => {
    const order: string[] = []
    const handle = fakeHandle()
    const backend: TerminalBackend = {
      name: 'herdr',
      closeOwned: vi.fn(async () => { order.push('close'); return true }),
      open: vi.fn(async () => { order.push('open'); return { handle, detail: 'new pane' } }),
      dispose: vi.fn(async () => { handle.detach?.() }),
    }
    const controller = new CliTerminalController(makeContext() as never, () => '/tmp', backend)
    const opened = await controller.openTerminal({ ...launch, mode: 'new' })
    expect(order).toEqual(['close', 'open'])
    expect(backend.closeOwned).toHaveBeenCalledWith(launch.id)
    expect(backend.open).toHaveBeenCalledWith(expect.objectContaining({ reuse: false }))
    expect(opened.status.backend).toBe('herdr')
    await controller.dispose()
    expect(handle.detach).toHaveBeenCalledTimes(1)
  })
})
