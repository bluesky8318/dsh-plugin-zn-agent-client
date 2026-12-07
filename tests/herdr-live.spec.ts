import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { buildAgentShellLaunch, type TerminalHandle } from '../src/acp/cli-terminal.ts'
import { HerdrTerminalBackend } from '../src/acp/herdr-terminal.ts'

const live = process.env.ZN_HERDR_LIVE === '1'
const execFileAsync = promisify(execFile)

interface Reader {
  iterator: AsyncIterator<string | Uint8Array>
  text: string
}

function readerOf(handle: TerminalHandle): Reader {
  return { iterator: handle.output![Symbol.asyncIterator](), text: '' }
}

async function readUntil(reader: Reader, expected: RegExp, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!expected.test(reader.text)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('等待终端输出超时：' + String(expected) + '\n' + reader.text.slice(-3000))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        reader.iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('读取 herdr 输出超时；目标=' + String(expected) + '\\n' + reader.text.slice(-3000)))
          }, remaining)
        }),
      ])
      if (result.done === true) throw new Error('herdr 输出提前结束\n' + reader.text.slice(-3000))
      reader.text += typeof result.value === 'string' ? result.value : Buffer.from(result.value).toString('utf8')
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

async function runHerdr(executable: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(executable, args, { env, encoding: 'utf8' })
  return stdout
}

async function waitForDefaultServer(executable: string, env: NodeJS.ProcessEnv): Promise<void> {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const status = await runHerdr(executable, env, ['status']).catch(() => '')
    if (status.includes('status: running')) return
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw new Error('隔离 herdr default server 启动超时')
}

function workspacesOf(payload: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(payload) as { result?: { workspaces?: Array<Record<string, unknown>> } }
  return parsed.result?.workspaces ?? []
}

function panesOf(payload: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(payload) as { result?: { panes?: Array<Record<string, unknown>> } }
  return parsed.result?.panes ?? []
}

describe.skipIf(!live)('真实 herdr 集成（ZN_HERDR_LIVE=1 才运行）', () => {
  it('启动、环境变量、输入、resize、attach 重连与清理', async () => {
    // herdr 的 Unix socket 位于 XDG_CONFIG_HOME 下；/tmp 可避免 macOS 临时目录造成 sock 路径超长。
    const configDir = await mkdtemp('/tmp/zn-herdr-live-')
    const diagnostics: string[] = []
    const executable = process.env.ZN_HERDR_BIN ?? '/opt/homebrew/bin/herdr'
    const session = 'zn-agent-live-' + String(process.pid)
    const env = { ...process.env, XDG_CONFIG_HOME: configDir }
    const backend = new HerdrTerminalBackend({
      executable: 'herdr',
      resolveExecutable: async () => executable,
      session,
      env,
      diagnostic: (message) => { diagnostics.push(message) },
    })
    const shell = process.env.ZN_HERDR_TEST_SHELL ?? '/bin/zsh'
    const launch = buildAgentShellLaunch(
      shell,
      'printf \'HERDR_OK:%s:%s\\n\' "${ZN_TEST// /_}" "$PWD"; exec ' + shell,
    )
    const spec = {
      id: 'live-terminal',
      displayName: 'Live herdr',
      argv: launch.argv,
      cwd: '/tmp',
      cols: 80,
      rows: 24,
      env: { ZN_TEST: 'hello world' },
      reuse: false,
    }
    let handle: TerminalHandle | undefined
    try {
      const opened = await backend.open(spec)
      handle = opened.handle
      expect(opened.detail).toContain('zn-agent-live-')
      const first = readerOf(handle)
      await readUntil(first, /HERDR_OK:hello_world:\/(?:private\/)?tmp/)

      await handle.write("printf 'INPUT_%s\\n' OK\r")
      await readUntil(first, /INPUT_OK/)
      await handle.resize(100, 40)
      await handle.write("stty size | tr ' ' '_'\r")
      await readUntil(first, /40_100/)

      const original = handle
      const reattached = await backend.open({ ...spec, reuse: true })
      handle = reattached.handle
      await original.done
      const second = readerOf(handle)
      await handle.write("printf 'REATTACH_%s\\n' OK\r")
      await readUntil(second, /REATTACH_OK/)

      await handle.terminate?.()
      await handle.done
      handle = undefined
      expect(diagnostics.join('\n')).toContain('已启动 herdr 命名会话')
    } finally {
      if (handle !== undefined) {
        await handle.terminate?.().catch(() => {})
      }
      await backend.dispose()
      const status = await execFileAsync(executable, ['--session', session, 'status'], { env })
        .then(({ stdout }) => stdout)
        .catch((error: unknown) => String(error))
      expect(status).not.toContain('status: running')
      await rm(configDir, { recursive: true, force: true })
    }
  }, 40_000)

  it('复用 default 与已有 cwd workspace，多 Agent 独立 tab，reload 后 attach', async () => {
    const configDir = await mkdtemp('/tmp/zn-herdr-default-shared-')
    const executable = process.env.ZN_HERDR_BIN ?? '/opt/homebrew/bin/herdr'
    const env = { ...process.env, XDG_CONFIG_HOME: configDir }
    const server = spawn(executable, ['server'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    const backends: HerdrTerminalBackend[] = []
    const handles = new Set<TerminalHandle>()
    try {
      await waitForDefaultServer(executable, env)
      const created = JSON.parse(await runHerdr(executable, env, [
        'workspace', 'create', '--cwd', '/tmp', '--label', 'Existing workspace', '--no-focus',
      ])) as { result: { root_pane: { workspace_id: string; pane_id: string } } }
      const workspaceId = created.result.root_pane.workspace_id
      const originalPaneId = created.result.root_pane.pane_id
      const backend = new HerdrTerminalBackend({ executable, env })
      backends.push(backend)
      const shell = process.env.ZN_HERDR_TEST_SHELL ?? '/bin/zsh'
      const makeSpec = (id: string, cwd: string, marker: string) => ({
        id,
        displayName: id,
        argv: buildAgentShellLaunch(shell, "printf '" + marker + ":%s\n' \"$PWD\"; exec " + shell).argv,
        cwd,
        cols: 80,
        rows: 24,
        env: {},
        reuse: false,
      })
      const specA = makeSpec('default-a', '/tmp', 'DEFAULT_A')
      const specB = makeSpec('default-b', '/private/tmp', 'DEFAULT_B')
      const [openedA, openedB] = await Promise.all([backend.open(specA), backend.open(specB)])
      handles.add(openedA.handle)
      handles.add(openedB.handle)
      const readerA = readerOf(openedA.handle)
      const readerB = readerOf(openedB.handle)
      await readUntil(readerA, /DEFAULT_A:\/(?:private\/)?tmp/)
      await readUntil(readerB, /DEFAULT_B:\/(?:private\/)?tmp/)
      expect(openedA.detail).toContain('herdr default')
      expect(openedA.detail).toContain('workspace Existing workspace')
      expect(openedB.detail).toContain('workspace Existing workspace')
      const paneA = openedA.detail.match(/pane (\S+)/)?.[1]
      const paneB = openedB.detail.match(/pane (\S+)/)?.[1]
      expect(paneA).toBeDefined()
      expect(paneB).toBeDefined()
      expect(paneA).not.toBe(paneB)
      expect(paneA).not.toBe(originalPaneId)
      expect(paneB).not.toBe(originalPaneId)
      const workspaces = workspacesOf(await runHerdr(executable, env, ['workspace', 'list']))
      expect(workspaces).toHaveLength(1)
      const panes = panesOf(await runHerdr(executable, env, ['pane', 'list', '--workspace', workspaceId]))
      expect(panes).toHaveLength(3)
      expect(panes.some((pane) => pane.pane_id === originalPaneId)).toBe(true)

      // 模拟插件 reload：只断开控制流；default server、workspace 与 Agent pane 全部保留。
      await backend.dispose()
      await Promise.all([openedA.handle.done, openedB.handle.done])
      handles.delete(openedA.handle)
      handles.delete(openedB.handle)
      expect(await runHerdr(executable, env, ['status'])).toContain('status: running')
      const reloaded = new HerdrTerminalBackend({ executable, env })
      backends.push(reloaded)
      // 新 backend 没有任何内存 handle：显式 close 仍只能按稳定 DSH 标签关闭 B。
      await expect(reloaded.closeOwned(specB.id)).resolves.toBe(true)
      await expect(runHerdr(executable, env, ['pane', 'get', String(paneB)])).rejects.toThrow()
      expect(await runHerdr(executable, env, ['pane', 'get', String(paneA)])).toContain(String(paneA))
      expect(await runHerdr(executable, env, ['status'])).toContain('status: running')
      const attached = await reloaded.open({ ...specA, reuse: true })
      handles.add(attached.handle)
      expect(attached.detail).toContain('pane ' + String(paneA))
      const readerAttached = readerOf(attached.handle)
      await attached.handle.write("printf 'DEFAULT_REATTACH_%s\n' OK\r")
      await readUntil(readerAttached, /DEFAULT_REATTACH_OK/)
      await attached.handle.terminate?.()
      await attached.handle.done
      handles.delete(attached.handle)
    } finally {
      for (const handle of handles) await handle.terminate?.().catch(() => {})
      for (const backend of backends) await backend.dispose().catch(() => {})
      await runHerdr(executable, env, ['server', 'stop']).catch(() => '')
      if (server.exitCode === null && !server.killed) server.kill('SIGTERM')
      await rm(configDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('插件拉起的 default server 在 dispose 后保留，同 cwd 并发复用且 Agent 全退出后 workspace 保留', async () => {
    const configDir = await mkdtemp('/tmp/zn-herdr-default-owned-')
    const executable = process.env.ZN_HERDR_BIN ?? '/opt/homebrew/bin/herdr'
    const env = { ...process.env, XDG_CONFIG_HOME: configDir }
    const diagnostics: string[] = []
    const backend = new HerdrTerminalBackend({
      executable,
      env,
      diagnostic: (message) => { diagnostics.push(message) },
    })
    const handles = new Set<TerminalHandle>()
    try {
      const shell = process.env.ZN_HERDR_TEST_SHELL ?? '/bin/zsh'
      const makeSpec = (id: string, marker: string) => ({
        id,
        displayName: id,
        argv: buildAgentShellLaunch(shell, "printf '" + marker + "\n'; exec " + shell).argv,
        cwd: '/tmp',
        cols: 80,
        rows: 24,
        env: {},
        reuse: false,
      })
      const [first, second] = await Promise.all([
        backend.open(makeSpec('owned-a', 'OWNED_A')),
        backend.open(makeSpec('owned-b', 'OWNED_B')),
      ])
      handles.add(first.handle)
      handles.add(second.handle)
      const readerA = readerOf(first.handle)
      const readerB = readerOf(second.handle)
      await readUntil(readerA, /OWNED_A/)
      await readUntil(readerB, /OWNED_B/)
      const workspaces = workspacesOf(await runHerdr(executable, env, ['workspace', 'list']))
      expect(workspaces).toHaveLength(1)
      expect(workspaces[0]?.label).toBe('tmp')
      expect(workspaces[0]?.tab_count).toBe(3)
      const workspaceId = workspaces[0]?.workspace_id

      // 两个 Agent 都从外部 herdr 可见的 shell 中退出；保留的 root shell 必须让 workspace 继续存在。
      await Promise.all([first.handle.write('exit\r'), second.handle.write('exit\r')])
      await Promise.all([first.handle.done, second.handle.done])
      handles.clear()
      let retained: Array<Record<string, unknown>> = []
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        retained = workspacesOf(await runHerdr(executable, env, ['workspace', 'list']))
        if (retained.length === 1 && retained[0]?.tab_count === 1) break
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
      expect(retained).toHaveLength(1)
      expect(retained[0]?.workspace_id).toBe(workspaceId)
      expect(retained[0]?.tab_count).toBe(1)
      expect(panesOf(await runHerdr(executable, env, ['pane', 'list', '--workspace', String(workspaceId)]))).toHaveLength(1)

      await backend.dispose()
      expect(diagnostics.join('\n')).toContain('已启动 herdr default server')
      expect(await runHerdr(executable, env, ['status'])).toContain('status: running')
    } finally {
      for (const handle of handles) await handle.terminate?.().catch(() => {})
      await backend.dispose().catch(() => {})
      await runHerdr(executable, env, ['server', 'stop']).catch(() => '')
      await rm(configDir, { recursive: true, force: true })
    }
  }, 60_000)
})
