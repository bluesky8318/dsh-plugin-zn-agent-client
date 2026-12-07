// @vitest-environment node
/**
 * 针对用户正在使用的 Rex server 的受控验证（ZN_REX_REAL_SERVER=1 才运行）。
 *
 * 与 rex-live.spec.ts 的区别：这里不起隔离 server，而是连真实 server（Rex GUI 也连在上面），
 * 用来确认会话探测、新建会话、窗口标签与尺寸所有权在真实环境里的表现。
 * 约束：只使用临时目录新建的会话；结束时删掉它，并断言其它会话的结构（窗口 / 块）前后一致。
 *
 * 运行：ZN_REX_REAL_SERVER=1 pnpm vitest run tests/rex-real-server.spec.ts（可用 ZN_REX_BIN 指定 rex CLI）。
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { buildAgentShellLaunch } from '../src/acp/cli-terminal.ts'
import { RexBridgeHandle, RexTerminalBackend } from '../src/acp/rex-terminal.ts'

const live = process.env.ZN_REX_REAL_SERVER === '1'
const execFileAsync = promisify(execFile)
/** rex 不在 PATH 里：Rex 应用自带的 RexServer 包里才有 CLI。 */
const DEFAULT_REX = join(
  homedir(),
  'Library',
  'Application Support',
  'com.superlogical.rex',
  'RexServer',
  'Versions',
  'Current',
  'Rex Server.app',
  'Contents',
  'MacOS',
  'rex',
)
const executable = process.env.ZN_REX_BIN ?? DEFAULT_REX
const LAUNCH_LINE =
  'printf \'REAL_OK:%s:%s\\n\' "$(echo "$ZN_TEST" | tr \' \' \'_\')" "$PWD"; exec /bin/zsh -f'
const diagnostics: string[] = []

async function rex(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(executable, ['--autostart=false', ...args], { maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

interface SessionShape {
  session_id: string
  label: string
  active_window_id: string
  windows: Array<{ window_id: string; label: string; blocks: string[] }>
}

/** 每个会话的结构（窗口与块），用来断言「别人的会话没被改动」。 */
async function snapshot(): Promise<SessionShape[]> {
  const list = JSON.parse(await rex(['ls', '--json'])) as { sessions?: Array<{ session_id: string; label?: string }> }
  const shapes: SessionShape[] = []
  for (const item of list.sessions ?? []) {
    const inspect = JSON.parse(await rex(['session', 'inspect', item.session_id, '--json'])) as {
      session_id?: string
      label?: string
      active_window_id?: string
      windows?: Array<{
        window_id: string
        label?: string
        layers?: Array<{ blocks?: Array<{ block_id: string }> }>
      }>
    }
    shapes.push({
      session_id: item.session_id,
      label: item.label ?? inspect.label ?? '',
      active_window_id: inspect.active_window_id ?? '',
      windows: (inspect.windows ?? []).map((window) => ({
        window_id: window.window_id,
        label: window.label ?? '',
        blocks: (window.layers ?? []).flatMap((layer) => (layer.blocks ?? []).map((block) => block.block_id)).sort(),
      })),
    })
  }
  return shapes.sort((a, b) => a.session_id.localeCompare(b.session_id))
}

/** 累积桥接补丁里的文本，按标记等待。 */
function readerOf(handle: RexBridgeHandle): { text(): string; waitFor(marker: string, what: string): Promise<void> } {
  if (handle.output === undefined) throw new Error('rex 句柄没有输出流')
  let text = ''
  let failure = ''
  let ended = false
  const waiting: Array<() => void> = []
  const notify = (): void => {
    for (const wake of waiting.splice(0)) wake()
  }
  void (async () => {
    try {
      for await (const chunk of handle.output ?? []) {
        text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        notify()
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    } finally {
      ended = true
      notify()
    }
  })()
  return {
    text: () => text,
    waitFor: (marker, what) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('等待超时：' + what + '\n--- 已收到的补丁尾部 ---\n' + text.slice(-600))),
          15_000,
        )
        const check = (): void => {
          if (text.includes(marker)) {
            clearTimeout(timer)
            resolve()
          } else if (ended) {
            clearTimeout(timer)
            reject(new Error('输出流在出现「' + what + '」之前结束：' + failure))
          } else {
            waiting.push(check)
          }
        }
        check()
      }),
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  throw new Error('等待超时：' + what)
}

describe.skipIf(!live)('真实 Rex server 受控验证（ZN_REX_REAL_SERVER=1 才运行；只用临时目录新建的会话）', () => {
  it('临时目录 → 新建会话；其它会话结构前后一致；结束后删掉临时会话', async () => {
    const before = await snapshot()
    const cwd = await mkdtemp(join(tmpdir(), 'zn-rex-real-'))
    const label = basename(cwd)
    const backend = new RexTerminalBackend({
      executable,
      diagnostic: (message) => {
        diagnostics.push(message)
      },
    })
    const geometries: string[] = []
    const started = Date.now()
    let handle: RexBridgeHandle | null = null
    let tempSessionId = ''
    try {
      const opened = await backend.open({
        id: 'real-probe:qoder',
        displayName: 'Real probe',
        argv: buildAgentShellLaunch('/bin/zsh', LAUNCH_LINE).argv,
        cwd,
        cols: 100,
        rows: 30,
        env: { ZN_TEST: 'real server' },
        reuse: true,
        incremental: true,
      })
      const openMs = Date.now() - started
      if (!(opened.handle instanceof RexBridgeHandle)) throw new Error('rex 后端返回的不是 RexBridgeHandle')
      handle = opened.handle
      handle.setListener?.({
        geometry: (cols, rows) => {
          geometries.push(cols + 'x' + rows)
        },
      })
      expect(opened.detail).toContain('rex · session ' + label + ' · block ')
      expect(opened.detail).toContain('新建会话')
      expect(await handle.ready).toEqual({ blockId: handle.id, created: true, cols: 100, rows: 30 })
      tempSessionId = ((await snapshot()).find((item) => item.label === label) ?? {}).session_id ?? ''
      expect(tempSessionId).not.toBe('')

      const out = readerOf(handle)
      await out.waitFor('REAL_OK:real_server', 'Agent 首屏')
      await handle.write("printf 'REAL_INPUT_%s\\n' OK\r")
      await out.waitFor('REAL_INPUT_OK', '输入后的命令输出')
      await handle.resize(120, 40)
      await waitFor(() => geometries.includes('120x40'), 'resize 后的 geometry 回调（实际：' + geometries.join(',') + '）')
      await handle.write('stty size\r')
      await out.waitFor('40 120', 'stty size 反映 120x40')
      await handle.write('exit 7\r')
      expect(await handle.done).toEqual({ exitCode: 7 })
      await handle.release()
      await handle.settled
      handle = null

      // Agent 退出、块回收后会话仍在（root shell 保留），里面只剩会话自带的 root 终端。
      const mineAfter = (await snapshot()).find((item) => item.label === label)
      expect(mineAfter?.windows.flatMap((window) => window.blocks)).toHaveLength(1)
      console.log(
        'REAL_SERVER_PROBE ' +
          JSON.stringify({
            openMs,
            geometries,
            sessionsBefore: before.map((item) => item.label),
            tempSessionId,
            diagnostics,
          }),
      )
    } finally {
      if (handle !== null) {
        await handle.detach()
        await handle.settled
      }
      await backend.dispose()
      if (tempSessionId !== '') await rex(['session', 'kill', tempSessionId]).catch(() => '')
      else await rex(['session', 'kill', label]).catch(() => '')
      await rm(cwd, { recursive: true, force: true })
    }

    const after = await snapshot()
    expect(after.map((item) => item.label)).not.toContain(label)
    expect(after).toEqual(before)
  }, 60_000)
})
