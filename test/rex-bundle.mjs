// 构建产物 + 真实 Rex（隔离 server）的端到端：加载宿主实际加载的 lib/index.js，
// 用假宿主 ctx 捕获路由 handler，像浏览器端一样打 open / stream / input / state / close。
// 它验证的是 bundle（内嵌的桥接 Lua 经 tsdown 打包后原样可用）+ 真实 Rex，
// 不依赖 DSH 宿主。浏览器半边（lib/client.js）不在这里测。
//
// 运行方式：先 pnpm build，再 ZN_REX_LIVE=1 node test/rex-bundle.mjs。
// 只连脚本自己起的隔离 rex server（临时 socket），不碰用户正在用的 Rex 会话。
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const DEFAULT_REX = join(homedir(), 'Library', 'Application Support', 'com.superlogical.rex', 'RexServer', 'Versions', 'Current', 'Rex Server.app', 'Contents', 'MacOS', 'rex')
const REX = process.env.ZN_REX_BIN ?? DEFAULT_REX
const GUARD = 'x-zn-agent-client'

if (process.env.ZN_REX_LIVE !== '1') {
  console.log('rex-bundle skipped（需要 ZN_REX_LIVE=1，并先 pnpm build）')
  process.exit(0)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(25)
  }
}

const workDir = await mkdtemp(join(tmpdir(), 'zn-rex-bundle-'))
const sessionLabel = basename(workDir)
const sock = 'unix:///tmp/zn-rex-bundle-' + process.pid + '.sock'
// 隔离 server 用去掉 REX_* 的环境启动；之后所有 CLI 调用都通过 REX_SERVER 指向它。
const plainEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('REX_')))
const serverEnv = { ...plainEnv, REX_SERVER: sock }
const rex = async (args) => (await run(REX, ['--autostart=false', ...args], { env: serverEnv })).stdout

// 插件在读到这些环境变量后才构造后端：必须先设好再 import bundle。
process.env.REX_SERVER = sock
process.env.ZN_AGENT_REX_BIN = REX
// 环境变量只启用 rex：万一 rex 不可用，直接回落内置 PTY（假宿主没有 PTY → 报错），
// 绝不落到 herdr 去动用户的 herdr server。设置页的「终端后端」在下面单独验证。
process.env.ZN_AGENT_TERMINAL_BACKEND = 'rex'
const { apply, name } = await import('../lib/index.js')

const server = spawn(REX, ['server', 'run', '--listen', sock], { stdio: 'ignore', env: plainEnv })
server.on('error', () => {})
const cleanups = []
const errors = []

try {
  await waitFor(async () => {
    try { await rex(['ls', '--json']); return true } catch { return false }
  }, '隔离 rex server 就绪', 15000)

  const routes = new Map()
  const ctx = {
    reflect: { provide() {} },
    subprocess: {},
    webServer: {
      register(route) { routes.set(route.path, route.handler); return () => {} },
    },
    workingDirectory: { defaultDirectory: workDir },
    sessions: { get() { return undefined } },
    tools: { register() { return () => {} } },
    subagents: { registerProvider() { return () => {} } },
    inject(services, fn) {
      if (services.includes('commands')) fn({ commands: { register() { return () => {} } } })
    },
    on() { return () => {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
    emit() {},
  }
  // 设置页的「终端后端」：宿主每次打开终端时现读，所以这里直接改 value 就等于改设置。
  const terminalBackend = { value: 'auto', get() { return this.value } }
  apply(ctx, {
    agents: { get: () => [{ id: 'zsh-probe', displayName: 'Bundle probe', command: '/bin/zsh', cliArgs: ['-f'], env: {}, workingDirectory: workDir }] },
    defaultAgent: { get: () => 'zsh-probe' },
    autoAllowPermissions: { get: () => true },
    logEvents: { get: () => true },
    terminalBackend,
  })
  assert.equal(name, 'dsh-plugin-zn-agent-client')

  const request = (path, body) => ({
    url: path,
    method: 'POST',
    headers: { [GUARD]: '1' },
    async *[Symbol.asyncIterator]() { yield JSON.stringify(body ?? {}) },
  })
  const response = () => ({
    code: 200,
    headers: {},
    chunks: [],
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers) { this.code = code; this.headers = headers ?? {}; this.headersSent = true },
    write(payload) { this.chunks.push(String(payload)); return true },
    end(payload) { if (payload !== undefined) this.chunks.push(String(payload)); this.writableEnded = true },
    once() {},
    off() {},
  })
  // 宿主注册的 wrapper 不返回 promise（内部 void route.handler(...)），所以按响应状态等。
  const call = async (path, body, { stream = false } = {}) => {
    const handler = routes.get(path)
    assert.equal(typeof handler, 'function', 'route not registered: ' + path)
    const res = response()
    handler(request(path, body), res)
    await waitFor(stream ? () => res.headersSent : () => res.writableEnded, path + ' 响应', 20000)
    return res
  }
  const callJson = async (path, body) => {
    const res = await call(path, body)
    assert.equal(res.code, 200, path + ' → ' + res.code + ' ' + res.chunks.join(''))
    return JSON.parse(res.chunks.join(''))
  }
  // 防误触头缺失必须是 403（真实宿主路由 wrapper 之外，路由自己的那道）。
  {
    const res = response()
    routes.get('/api/zn-agent-client/state')({ url: '/api/zn-agent-client/state', method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield '{}' } }, res)
    await waitFor(() => res.writableEnded, '403 响应')
    assert.equal(res.code, 403)
  }

  const TERMINAL = 'bundle-probe-1'
  const before = await callJson('/api/zn-agent-client/state', {})
  assert.deepEqual(before.terminals, {})

  const t0 = Date.now()
  const opened = await callJson('/api/zn-agent-client/open', { id: 'zsh-probe', terminal: TERMINAL, mode: 'attach', cols: 100, rows: 30, cwd: workDir })
  const openMs = Date.now() - t0
  assert.equal(opened.ok, true)
  assert.equal(opened.info.backend, 'rex')
  assert.match(opened.info.backendNote, new RegExp('^rex · session ' + sessionLabel + ' · block block:'))
  assert.equal(opened.info.state, 'running')
  assert.equal(opened.info.cols, 100)
  assert.equal(opened.info.rows, 30)

  const state1 = await callJson('/api/zn-agent-client/state', {})
  assert.equal(state1.terminals[TERMINAL].backend, 'rex')

  // SSE：像浏览器一样挂一条流，收集 data: 帧。
  const attach = async (terminal) => {
    const res = await call('/api/zn-agent-client/stream', { terminal }, { stream: true })
    assert.equal(res.code, 200)
    assert.match(String(res.headers['content-type']), /text\/event-stream/)
    assert.equal(res.writableEnded, false)
    const frames = () => res.chunks.join('').split('\n\n')
      .flatMap((block) => block.split('\n'))
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)))
    const seenText = () => frames().map((frame) => (frame.type === 'snapshot' ? frame.screen : frame.type === 'output' ? frame.data : '')).join('')
    return { frames, seenText }
  }
  const sse = await attach(TERMINAL)

  // 输入 → 回显（等待串不能出现在键入的命令行里）。
  const write = (data) => callJson('/api/zn-agent-client/input', { terminal: TERMINAL, type: 'write', data })
  await write("printf 'BUNDLE_OK_%s\\n' RUN\r")
  await waitFor(() => sse.seenText().includes('BUNDLE_OK_RUN'), '输入回显')

  // 尺寸：DSH 请求 resize → 桥接成为尺寸 owner → 回 geometry 帧 → 状态跟随实际尺寸。
  await callJson('/api/zn-agent-client/input', { terminal: TERMINAL, type: 'resize', cols: 120, rows: 40 })
  await waitFor(() => sse.frames().some((frame) => frame.type === 'geometry' && frame.cols === 120 && frame.rows === 40), 'geometry 120x40')
  await write('stty size\r')
  await waitFor(() => sse.seenText().includes('40 120'), 'stty size 回显 40 120')
  const state2 = await callJson('/api/zn-agent-client/state', {})
  assert.equal(state2.terminals[TERMINAL].cols, 120)
  assert.equal(state2.terminals[TERMINAL].rows, 40)

  const dshBlocks = async () => (JSON.parse(await rex(['block', 'ls', '-s', sessionLabel, '--json'])).blocks ?? [])
    .filter((block) => String(block.label ?? '').startsWith('DSH · '))

  // Agent 退出 → exited 状态帧（退出码透传）→ Rex 里的页签随即自动关闭（不用谁来关）。
  await write('exit 5\r')
  const exited = await waitFor(() => sse.frames().find((frame) => frame.type === 'state' && frame.info.state === 'exited'), 'exited 状态帧')
  assert.equal(exited.info.exitCode, 5)
  // Agent 退出后记录即离开内存清单；Rex 里的页签由桥接在带回最终画面和退出码之后关掉。
  const state3 = await callJson('/api/zn-agent-client/state', {})
  assert.equal(state3.terminals[TERMINAL], undefined)
  await waitFor(async () => (await dshBlocks()).length === 0, 'Agent 退出后 Rex 页签自动关闭')
  // 再关一次是空操作：已经没有东西可回收。
  const closed = await callJson('/api/zn-agent-client/close', { terminal: TERMINAL })
  assert.equal(closed.closed, false)

  // —— 设置页「终端后端」热切换：同一个已加载的 bundle，不重新 apply ——
  const TERMINAL_2 = 'bundle-probe-2'
  const openSecond = () => call('/api/zn-agent-client/open', { id: 'zsh-probe', terminal: TERMINAL_2, mode: 'attach', cols: 100, rows: 30, cwd: workDir })

  // 1) 显式选内置 PTY：盖过环境变量 ZN_AGENT_TERMINAL_BACKEND=rex。假宿主没有 PTY 服务 →
  //    明确报错，而不是悄悄回落到 Rex；Rex 里也不开窗口。
  terminalBackend.value = 'pty'
  const refused = await openSecond()
  assert.equal(refused.code, 500)
  const refusedBody = JSON.parse(refused.chunks.join(''))
  assert.equal(refusedBody.ok, false)
  assert.match(refusedBody.error, /未提供 subprocess\.spawnTerminal/)
  assert.deepEqual(await dshBlocks(), [], '选了内置 PTY 时不应在 Rex 里开窗口')

  // 2) 改回自动：下一个新开的终端又走 Rex。
  terminalBackend.value = 'auto'
  const reopened = await openSecond()
  assert.equal(reopened.code, 200, reopened.chunks.join(''))
  assert.equal(JSON.parse(reopened.chunks.join('')).info.backend, 'rex')
  const sse2 = await attach(TERMINAL_2)
  const writeTo = (terminal, data) => callJson('/api/zn-agent-client/input', { terminal, type: 'write', data })
  await writeTo(TERMINAL_2, "printf 'BUNDLE2_OK_%s\\n' RUN\r")
  await waitFor(() => sse2.seenText().includes('BUNDLE2_OK_RUN'), '第二个终端输入回显')
  assert.equal((await dshBlocks()).length, 1)

  // 3) Agent 还在跑时把设置切到内置 PTY 再关闭：仍要找到 Rex 里的那个窗口（找回旧终端与当前选择无关）。
  terminalBackend.value = 'pty'
  const closed2 = await callJson('/api/zn-agent-client/close', { terminal: TERMINAL_2 })
  assert.equal(closed2.closed, true)
  await waitFor(async () => (await dshBlocks()).length === 0, '关闭运行中的终端回收 Rex 里的 DSH 窗口')

  // 4) Agent 自己退出：页签自动关闭，Rex 里不留窗口；之后再 close 没有东西可回收。
  terminalBackend.value = 'auto'
  const TERMINAL_3 = 'bundle-probe-3'
  const third = await call('/api/zn-agent-client/open', { id: 'zsh-probe', terminal: TERMINAL_3, mode: 'attach', cols: 100, rows: 30, cwd: workDir })
  assert.equal(third.code, 200, third.chunks.join(''))
  const sse3 = await attach(TERMINAL_3)
  await writeTo(TERMINAL_3, "printf 'BUNDLE3_OK_%s\\n' RUN\r")
  await waitFor(() => sse3.seenText().includes('BUNDLE3_OK_RUN'), '第三个终端输入回显')
  await writeTo(TERMINAL_3, 'exit 0\r')
  await waitFor(() => sse3.frames().find((frame) => frame.type === 'state' && frame.info.state === 'exited'), '第三个 agent 退出')
  await waitFor(async () => (await dshBlocks()).length === 0, 'Agent 退出后 Rex 页签自动关闭')
  const closed3 = await callJson('/api/zn-agent-client/close', { terminal: TERMINAL_3 })
  assert.equal(closed3.closed, false, '页签已自动关闭，close 无事可做')

  // 插件停用：路由注销 + 控制器 dispose（只 detach，不动 Rex 里其余窗口）。
  for (const cleanup of cleanups.reverse()) await cleanup()
  const sessions = JSON.parse(await rex(['ls', '--json'])).sessions ?? []
  assert.deepEqual(sessions.map((item) => item.label), [sessionLabel])
  console.log('rex-bundle ok（open ' + openMs + 'ms）')
} catch (error) {
  errors.push(error)
} finally {
  for (const cleanup of cleanups.reverse()) { try { await cleanup() } catch { /* 已停用 */ } }
  try { await rex(['session', 'kill', sessionLabel]) } catch { /* 会话可能不存在 */ }
  if (server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM')
    await Promise.race([once(server, 'close'), sleep(8000)])
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL')
  }
  await rm(workDir, { recursive: true, force: true })
  // 排除脚本自己和启动它的 shell（命令行里可能带着同样的关键字）。
  const self = new Set([String(process.pid), String(process.ppid)])
  const ps = (await run('ps', ['-axo', 'pid=,command='])).stdout.split('\n')
    .filter((line) => line.trim() !== '' && !self.has(line.trim().split(/\s+/)[0]))
    .filter((line) => line.includes('zn-rex-bundle-') || /cat .*bridge\.fifo/.test(line))
  if (ps.length > 0) errors.push(new Error('残留进程：\n' + ps.join('\n')))
}

if (errors.length > 0) {
  for (const error of errors) console.error(error)
  process.exit(1)
}
