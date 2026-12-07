import { execFileSync, spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  buildHerdrExecInput,
  canonicalHerdrPath,
  HerdrControlHandle,
  herdrTerminalTabLabel,
  HerdrTerminalBackend,
  parseHerdrControlLine,
  quotePosixArgument,
} from '../src/acp/herdr-terminal.ts'
import {
  CliTerminalController,
  type TerminalBackend,
  type TerminalHandle,
} from '../src/acp/cli-terminal.ts'

describe('herdr 启动行', () => {
  it('保留 argv 边界与单引号', () => {
    expect(quotePosixArgument("a b's")).toBe("'a b'\"'\"'s'")
    const line = buildHerdrExecInput(['/bin/zsh', '-il', '-c', `printf '%s' "$P"; exit 7`])
    expect(line.startsWith("exec '/bin/zsh' '-il' '-c' ")).toBe(true)
    expect(line.endsWith('\r')).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('真实 POSIX shell 执行后参数不拆分', () => {
    const line = buildHerdrExecInput(['/bin/sh', '-c', 'printf "%s" "$1"', 'sh', "a b's"])
    const output = execFileSync('/bin/sh', ['-c', line.trim()], { encoding: 'utf8' })
    expect(output).toBe("a b's")
  })
})

describe('herdr 工作区身份', () => {
  it.skipIf(process.platform !== 'darwin')('把 /tmp 与 /private/tmp 识别为同一工作区路径', async () => {
    expect(await canonicalHerdrPath('/tmp')).toBe(await canonicalHerdrPath('/private/tmp'))
  })

  it('终端标签稳定且不会把同名 Agent 的不同 DSH 会话混在一起', () => {
    const first = herdrTerminalTabLabel('session-a:qoder', 'Qoder CLI')
    expect(first).toBe(herdrTerminalTabLabel('session-a:qoder', 'Qoder CLI'))
    expect(first).toContain('DSH · Qoder CLI · ')
    expect(first).not.toBe(herdrTerminalTabLabel('session-b:qoder', 'Qoder CLI'))
  })
})

describe('herdr NDJSON 控制流', () => {
  it('把 terminal.frame 的 base64 还原成 ANSI 字节', () => {
    const ansi = '\u001b[2Jhello 世界'
    const event = parseHerdrControlLine(JSON.stringify({
      type: 'terminal.frame',
      seq: 1,
      full: true,
      encoding: 'ansi',
      bytes: Buffer.from(ansi).toString('base64'),
    }))
    expect(event.kind).toBe('frame')
    if (event.kind === 'frame') expect(Buffer.from(event.data).toString('utf8')).toBe(ansi)
  })

  it('识别 terminal.closed 并拒绝非 ANSI 帧', () => {
    expect(parseHerdrControlLine('{"type":"terminal.closed","reason":"terminal exited"}')).toEqual({
      kind: 'closed',
      reason: 'terminal exited',
    })
    expect(() => parseHerdrControlLine('{"type":"terminal.frame","encoding":"utf8","bytes":"eA=="}')).toThrow('不支持')
  })

  it('输入和 resize 都编码为 herdr 命令，输出继续走 TerminalHandle', async () => {
    const source = [
      "const frame=(s)=>process.stdout.write(JSON.stringify({type:'terminal.frame',encoding:'ansi',bytes:Buffer.from(s).toString('base64')})+'\\n')",
      "frame('ready')",
      "let b='';process.stdin.on('data',d=>{b+=d;for(;;){const n=b.indexOf('\\n');if(n<0)break;const line=b.slice(0,n);b=b.slice(n+1);if(line)frame(line)}})",
    ].join(';')
    const child = spawn(process.execPath, ['-e', source], { stdio: ['pipe', 'pipe', 'pipe'] })
    const handle = new HerdrControlHandle(child, async () => {}, () => {})
    try {
      await handle.waitReady(2000)
      const iterator = handle.output[Symbol.asyncIterator]()
      expect(Buffer.from((await iterator.next()).value).toString()).toBe('ready')
      await handle.write('\u0003')
      const input = (await iterator.next()).value as Uint8Array
      expect(JSON.parse(Buffer.from(input).toString())).toEqual({
        type: 'terminal.input',
        bytes: Buffer.from('\u0003').toString('base64'),
      })
      await handle.resize(120, 40)
      const resized = (await iterator.next()).value as Uint8Array
      expect(JSON.parse(Buffer.from(resized).toString())).toEqual({
        type: 'terminal.resize', cols: 120, rows: 40,
      })
    } finally {
      handle.dispose()
      await handle.done
    }
  })
})

function fakeHandle(): TerminalHandle {
  return {
    output: (async function* () {})(),
    write: async () => {},
    resize: async () => {},
    done: Promise.resolve({ exitCode: 0 }),
  }
}

function fakeSubprocess(spawned: { count: number }) {
  return {
    terminalEnvironment: async () => ({ platform: process.platform, defaultShell: '/bin/sh' }),
    resolveExecutable: async (candidate: string) => candidate,
    spawnTerminal: async () => {
      spawned.count += 1
      return fakeHandle()
    },
  }
}

const openSpec = {
  id: 'session:claude',
  agentId: 'claude',
  displayName: 'Claude',
  command: 'claude',
  cwd: '/tmp',
  mode: 'new' as const,
}

describe('终端后端选择与回落', () => {
  it('herdr 成功时不 spawn PTY，并暴露后端状态', async () => {
    const spawned = { count: 0 }
    let reuse: boolean | undefined
    const backend: TerminalBackend = {
      name: 'herdr',
      open: async (spec) => {
        reuse = spec.reuse
        expect(spec.argv[0]).toBe('/bin/sh')
        return { handle: fakeHandle(), detail: 'herdr test pane' }
      },
    }
    const controller = new CliTerminalController(fakeSubprocess(spawned), () => '/tmp', backend)
    const terminal = await controller.openTerminal(openSpec)
    expect(reuse).toBe(false)
    expect(spawned.count).toBe(0)
    expect(terminal.status.backend).toBe('herdr')
    expect(terminal.status.backendNote).toBe('herdr test pane')
  })

  it('herdr 失败时自动回落原 PTY，并保留诊断', async () => {
    const spawned = { count: 0 }
    const diagnostics: string[] = []
    const backend: TerminalBackend = {
      name: 'herdr',
      open: async () => { throw new Error('herdr missing') },
    }
    const controller = new CliTerminalController(
      fakeSubprocess(spawned),
      () => '/tmp',
      backend,
      (message) => { diagnostics.push(message) },
    )
    const terminal = await controller.openTerminal(openSpec)
    expect(spawned.count).toBe(1)
    expect(terminal.status.backend).toBe('pty')
    expect(terminal.status.backendNote).toContain('herdr missing')
    expect(diagnostics).toHaveLength(1)
  })

  it('完整控制器 dispose 只 detach herdr，不写 exit 或 terminate pane', async () => {
    let finish!: (value: { exitCode: number }) => void
    const done = new Promise<{ exitCode: number }>((resolve) => { finish = resolve })
    let writes = ''
    let terminated = 0
    let backendDisposed = 0
    const handle: TerminalHandle = {
      output: (async function* () { await done })(),
      write: async (data: string) => { writes += data },
      resize: async () => {},
      terminate: async () => { terminated += 1 },
      done,
    }
    const backend: TerminalBackend = {
      name: 'herdr',
      open: async () => ({ handle, detail: 'herdr test pane' }),
      dispose: async () => {
        backendDisposed += 1
        finish({ exitCode: 0 })
      },
    }
    const controller = new CliTerminalController(fakeSubprocess({ count: 0 }), () => '/tmp', backend)
    await controller.openTerminal(openSpec)
    await controller.dispose()
    expect(writes).toBe('')
    expect(terminated).toBe(0)
    expect(backendDisposed).toBe(1)
  })

  it('真实探测不到 herdr 可执行文件时也回落 PTY', async () => {
    const spawned = { count: 0 }
    const backend = new HerdrTerminalBackend({
      executable: `/definitely/missing/herdr-${String(process.pid)}`,
      startupTimeoutMs: 1000,
    })
    const controller = new CliTerminalController(fakeSubprocess(spawned), () => '/tmp', backend)
    try {
      const terminal = await controller.openTerminal(openSpec)
      expect(spawned.count).toBe(1)
      expect(terminal.status.backend).toBe('pty')
      expect(terminal.status.backendNote).toContain('已回落内置 PTY')
    } finally {
      await controller.dispose()
    }
  })
})
