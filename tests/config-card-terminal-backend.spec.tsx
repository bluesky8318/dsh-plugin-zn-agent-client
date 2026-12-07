// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildOps, ConfigCard } from '../src/client/config-card.tsx'
import type { ConfigSnapshot } from '../src/client/config-form.ts'
import { en } from '../src/client/locales.ts'

function draft(terminalBackend: string) {
  return {
    agents: [],
    defaultAgent: '',
    autoAllow: false,
    logEvents: false,
    terminalBackend,
    handoffLlm: false,
    handoffTail: '',
    handoffLlmBaseUrl: '',
    handoffLlmModel: '',
    handoffLlmApiKeyEnv: '',
    handoffLlmPrompt: '',
  }
}

/** 宿主给出的一份「全是缺省值」的已接受配置：这样 buildOps 只会剩下被测字段的操作。 */
const DEFAULTS = {
  agents: [],
  defaultAgent: '',
  autoAllowPermissions: false,
  logEvents: false,
  handoffLlm: false,
  handoffTail: '',
  handoffLlmBaseUrl: '',
  handoffLlmModel: '',
  handoffLlmApiKeyEnv: '',
  handoffLlmPrompt: '',
}

function acceptedWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...DEFAULTS, ...overrides }
}

function snapshotWith(overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot {
  return { status: 'ready', writable: true, revision: 7, value: acceptedWith(), base: {}, user: {}, ...overrides }
}

function renderCard(snapshot: ConfigSnapshot) {
  const submit = vi.fn(async () => true)
  const props = {
    view: 'page',
    t: (key: string): string => (en as Record<string, string>)[key] ?? key,
    useTemplateConfig: (selector: (state: ConfigSnapshot) => unknown): unknown => selector(snapshot),
    submit,
  } as unknown as ComponentProps<typeof ConfigCard>
  const screen = render(<ConfigCard {...props} />)
  return { submit, ...screen }
}

afterEach(() => {
  cleanup()
})

describe('buildOps: terminal backend select', () => {
  it('writes a backend that differs from the accepted value', () => {
    expect(buildOps(acceptedWith(), {}, draft('pty'))).toEqual([{ op: 'set', path: ['terminalBackend'], value: 'pty' }])
  })

  it('clears the override when the selection equals the assembled value', () => {
    expect(buildOps(acceptedWith({ terminalBackend: 'pty' }), {}, draft('auto'))).toEqual([{ op: 'unset', path: ['terminalBackend'] }])
  })

  it('writes auto explicitly when the assembled layer pins another backend', () => {
    expect(buildOps(acceptedWith({ terminalBackend: 'pty' }), { terminalBackend: 'herdr' }, draft('auto'))).toEqual([
      { op: 'set', path: ['terminalBackend'], value: 'auto' },
    ])
  })

  it('does not rewrite an accepted value that only differs in case, or is unreadable', () => {
    expect(buildOps(acceptedWith({ terminalBackend: ' PTY ' }), {}, draft('pty'))).toEqual([])
    expect(buildOps(acceptedWith({ terminalBackend: 'bogus' }), {}, draft('auto'))).toEqual([])
  })
})

describe('ConfigCard: terminal backend select', () => {
  it('offers the four backends and saves the chosen one', async () => {
    const { submit, container } = renderCard(snapshotWith())
    const select = container.querySelector('#znac-terminal-backend') as HTMLSelectElement
    expect(select.value).toBe('auto')
    expect([...select.options].map((option) => option.value)).toEqual(['auto', 'rex', 'herdr', 'pty'])
    expect([...select.options].map((option) => option.textContent)).toEqual([
      en['field.terminalBackend.auto'],
      en['field.terminalBackend.rex'],
      en['field.terminalBackend.herdr'],
      en['field.terminalBackend.pty'],
    ])
    const save = container.querySelector('button[type="submit"]') as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(select, { target: { value: 'herdr' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await waitFor(() => {
      expect(submit).toHaveBeenCalledWith([{ op: 'set', path: ['terminalBackend'], value: 'herdr' }], 7)
    })
  })

  it('shows the accepted backend and marks it when the user layer overrides it', () => {
    const { container } = renderCard(snapshotWith({
      value: acceptedWith({ terminalBackend: 'pty' }),
      base: {},
      user: { terminalBackend: 'pty' },
    }))
    const select = container.querySelector('#znac-terminal-backend') as HTMLSelectElement
    expect(select.value).toBe('pty')
    expect(select.disabled).toBe(false)
    expect(container.querySelector('.znac-badge')?.textContent).toBe(en['card.overridden'])
  })
})
