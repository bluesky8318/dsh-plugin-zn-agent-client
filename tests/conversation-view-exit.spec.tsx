// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentTerminalSession, SessionState } from '../src/client/agent-stream.ts'
import { EmbeddedTerminal } from '../src/client/conversation-view.tsx'

function fakeSession() {
  let snapshot: SessionState = { phase: 'live', writable: true, info: undefined, error: '' }
  const listeners = new Set<() => void>()
  const publish = (next: SessionState): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const session = {
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }),
    getSnapshot: vi.fn(() => snapshot),
    attach: vi.fn(),
    detach: vi.fn(),
    syncTheme: vi.fn(),
    setNoticeHandler: vi.fn(),
    setContextMenuHandler: vi.fn(),
    hasSelection: vi.fn(() => false),
    restart: vi.fn(async () => {
      publish({ phase: 'connecting', writable: false, info: undefined, error: '' })
    }),
  }
  return { session: session as unknown as AgentTerminalSession, publish }
}

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      media: '(prefers-color-scheme: dark)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
})

afterEach(() => { cleanup() })

describe('EmbeddedTerminal exit feedback', () => {
  it('removes the stale CLI screen on exit and remounts a fresh terminal on restart', async () => {
    const { session, publish } = fakeSession()
    const view = render(
      <EmbeddedTerminal
        session={session}
        active={true}
        idleHint="idle"
        displayName="Qoder"
        launchingLabel="Starting"
        exitedLabel="Session ended"
        errorLabel="Error"
        restartLabel="Restart"
        t={(key) => key}
        onNotice={() => {}}
      />,
    )

    expect(view.container.querySelector('.znac-agent-term')).not.toBeNull()
    expect(session.attach).toHaveBeenCalledTimes(1)

    act(() => {
      publish({ phase: 'exited', writable: false, info: undefined, error: '' })
    })
    expect(view.container.querySelector('.znac-agent-term')).toBeNull()
    expect(view.container.querySelector('.znac-view-exited')?.textContent).toContain('Session ended')
    expect(session.detach).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByRole('button', { name: 'Restart' }))
    await waitFor(() => {
      expect(view.container.querySelector('.znac-agent-term')).not.toBeNull()
      expect(session.attach).toHaveBeenCalledTimes(2)
    })
    expect(view.container.querySelector('.znac-view-exited')).toBeNull()
    expect(session.restart).toHaveBeenCalledTimes(1)
  })

  it('shows the exit error without retaining the terminal DOM', () => {
    const { session, publish } = fakeSession()
    const view = render(
      <EmbeddedTerminal
        session={session}
        active={true}
        idleHint="idle"
        displayName="Qoder"
        launchingLabel="Starting"
        exitedLabel="Session ended"
        errorLabel="Error"
        restartLabel="Restart"
        t={(key) => key}
        onNotice={() => {}}
      />,
    )
    act(() => {
      publish({ phase: 'exited', writable: false, info: undefined, error: 'process exited 1' })
    })
    expect(view.getByRole('status').textContent).toContain('Error: process exited 1')
    expect(view.container.querySelector('.znac-agent-term')).toBeNull()
  })
})
