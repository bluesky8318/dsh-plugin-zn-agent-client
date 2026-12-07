#!/usr/bin/env node
// 单测用的假 rex do 桥接：进程契约与 REX_BRIDGE_LUA 相同（env ZN_REX_BRIDGE_CONFIG、
// stdout 的 JSON 行与 "F <head> <content>" 帧、命名管道命令），只是把「Rex 状态」
// 放进一个 JSON 文件，所以不需要装 Rex 就能跑 RexBridgeHandle / RexTerminalBackend。
//
// 测试控制（都走 env）：
//   ZN_FAKE_REX_STATE   状态文件路径（必需）
//   ZN_FAKE_REX_LOG     追加写的事件日志（spawn / cat / 命令）
//   ZN_FAKE_REX_FAIL=1            一启动就报错退出（模拟会话不存在）
//   ZN_FAKE_REX_LATE_CAT=<ms>     延迟这么久才起 cat（模拟桥接还没接通输入就被销毁）
//   ZN_FAKE_REX_STUBBORN=1        忽略 SIGTERM（逼宿主走 SIGKILL）
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'

const config = JSON.parse(process.env.ZN_REX_BRIDGE_CONFIG ?? '{}')
const statePath = process.env.ZN_FAKE_REX_STATE ?? ''
const logPath = process.env.ZN_FAKE_REX_LOG ?? ''
const lockPath = statePath + '.lock'
if (statePath === '') {
  process.stdout.write(JSON.stringify({ type: 'error', where: 'config', error: 'ZN_FAKE_REX_STATE is required' }) + '\n')
  process.exit(2)
}

const log = (entry) => {
  if (logPath !== '') appendFileSync(logPath, JSON.stringify(entry) + '\n')
}
const readState = () => JSON.parse(readFileSync(statePath, 'utf8'))
const emit = (event) => {
  if (process.stdout.writable) process.stdout.write(JSON.stringify(event) + '\n')
}
// macOS 上管道是异步写的：刚写完就 exit 会把最后的帧截断，等 stdout 排空再退。
const exitNow = (code) => {
  process.stdout.write('', () => process.exit(code))
}
const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// 同一时刻可能有多个桥接进程（多个终端）改同一份状态：读—改—写必须在锁里做，
// 否则后写的会把前一个刚建的块盖掉。真 Rex server 是单进程串行处理的，没有这个问题。
function withState(mutate) {
  for (;;) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: 'wx' })
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        // 持锁的进程死了（crash 命令）会留下锁：超过 2 秒的锁视为残留。
        if (Date.now() - statSync(lockPath).mtimeMs > 2000) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        // 锁刚被别人释放了。
      }
      sleepSync(3)
    }
  }
  try {
    const state = readState()
    mutate(state)
    // 先写临时文件再改名：测试侧随时会读状态文件，直接覆盖会让它读到半截 JSON。
    writeFileSync(statePath + '.writing', JSON.stringify(state))
    renameSync(statePath + '.writing', statePath)
    return state
  } finally {
    rmSync(lockPath, { force: true })
  }
}

if (process.env.ZN_FAKE_REX_STUBBORN === '1') process.on('SIGTERM', () => {})

let cols = 80
let rows = 24
// 本进程镜像的是哪个块（同一路径下可能有多个桥接进程，不能靠状态文件里的「当前块」）。
let current = null
const lines = ['fake rex block', 'ready']

function frame(text) {
  if (text !== undefined) lines.push(text)
  const content = lines.join('\r\n') + '\u001b[' + lines.length + ';1H\u001b[0m'
  const head = JSON.stringify({
    type: 'frame',
    cols,
    rows,
    alt: false,
    visible: true,
    trimmed: false,
    cpu: 0.1,
    bytes: Buffer.byteLength(content),
    modes: '',
  })
  process.stdout.write('F ' + Buffer.byteLength(head) + ' ' + Buffer.byteLength(content) + '\n' + head + '\n' + content + '\n')
}

const parseCommand = (text) => {
  try {
    const value = JSON.parse(String(text))
    if (value !== null && typeof value === 'object' && typeof value.op === 'string') return value
  } catch {
    // 不是命令。
  }
  return null
}

function handle(raw) {
  const line = raw.trim()
  if (line === '') return
  const command = parseCommand(line)
  if (command === null) return
  log(command)
  switch (command.op) {
    case 'write':
      // 宿主只暴露 write(data)（往终端里打字）。测试要发控制命令时，把命令的 JSON 当作一行输入打进去：
      // 这里认出来后按命令处理，省得为了测试给 RexBridgeHandle 开后门。
      {
        const inner = parseCommand(command.data)
        if (inner !== null) handle(command.data)
      }
      return
    case 'resize':
      cols = command.cols
      rows = command.rows
      // 尺寸记在块上：重新附着时拿到的是块的实际尺寸，不是调用方这次想要的尺寸。
      withState((state) => {
        const block = state.blocks.find((item) => item.block_id === current)
        if (block !== undefined) {
          block.cols = cols
          block.rows = rows
        }
      })
      emit({ type: 'geometry', cols, rows })
      frame()
      return
    case 'say':
      frame(command.text)
      return
    case 'splitframe':
      // 同一帧拆成三段写，验证宿主能跨 chunk 重组。
      {
        const saved = lines.length
        lines.push(command.text)
        const content = lines.join('\r\n') + '\u001b[' + lines.length + ';1H\u001b[0m'
        const head = JSON.stringify({ type: 'frame', cols, rows, alt: false, visible: true, trimmed: false, cpu: 0.1, bytes: content.length, modes: '' })
        const payload = 'F ' + Buffer.byteLength(head) + ' ' + Buffer.byteLength(content) + '\n' + head + '\n' + content + '\n'
        const cut = Math.floor(payload.length / 3)
        process.stdout.write(payload.slice(0, cut + 7))
        setImmediate(() => {
          process.stdout.write(payload.slice(cut + 7, cut * 2 + 1))
          setImmediate(() => process.stdout.write(payload.slice(cut * 2 + 1)))
        })
        lines.splice(saved, 1)
      }
      return
    case 'garbage':
      process.stdout.write('not json\n\n{"type":"warn","where":"test","error":"just a warning"}\n')
      return
    case 'badframe':
      process.stdout.write('F not-a-number 4\n')
      return
    case 'error':
      emit({ type: 'error', where: command.where ?? 'test', error: command.error ?? 'boom' })
      return
    case 'exit':
      withState((state) => {
        const block = state.blocks.find((item) => item.block_id === current)
        if (block !== undefined) {
          block.exited = true
          block.exit_code = command.code
        }
      })
      lines.push('final output')
      frame()
      emit({ type: 'exited', exit_code: command.code, error: 'exit status ' + command.code })
      if (command.crash === true) {
        // 模拟桥接在 exited 之后、关页签之前崩掉：宿主得自己按标签补关。
        // exitNow 是异步退出的，必须 return，否则下面的正常关块分支也会执行。
        exitNow(9)
        return
      }
      if (command.keep === true) {
        // 模拟关块失败：块还在，桥接只能报 closed / remote，宿主据此按标签补关。
        emit({ type: 'warn', where: 'exit-close', error: 'block still present after close' })
        emit({ type: 'closed', by: 'remote' })
      } else {
        // 和真桥接一致：exited 之后把块关掉（keep-open 的块 Rex 不会自己收），再退出。
        withState((state) => {
          state.blocks = state.blocks.filter((item) => item.block_id !== current)
        })
        emit({ type: 'closed', by: 'self' })
      }
      exitNow(0)
      return
    case 'close':
      withState((state) => {
        state.blocks = state.blocks.filter((item) => item.block_id !== current)
      })
      emit({ type: 'closed', by: 'self' })
      exitNow(0)
      return
    case 'remote-close':
      withState((state) => {
        state.blocks = state.blocks.filter((item) => item.block_id !== current)
      })
      emit({ type: 'closed', by: 'remote' })
      exitNow(0)
      return
    case 'crash':
      process.exit(9)
      return
    case 'stop':
      process.exit(0)
      return
    default:
      emit({ type: 'warn', where: 'command', error: 'unknown op ' + String(command.op) })
  }
}

function startCat() {
  const cat = spawn('cat', [config.fifo], { stdio: ['ignore', 'pipe', 'ignore'] })
  log({ event: 'cat', pid: cat.pid })
  let buffer = ''
  cat.stdout.setEncoding('utf8')
  cat.stdout.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      handle(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  })
}

function main() {
  if (process.env.ZN_FAKE_REX_FAIL === '1') {
    emit({ type: 'error', where: 'attach', error: 'session not found' })
    process.exit(3)
  }
  const { fifo, ...rest } = config
  log({ event: 'spawn', config: rest })
  let block
  let created = false
  withState((state) => {
    if (config.block !== undefined && state.blocks.every((item) => item.block_id !== config.block)) {
      emit({ type: 'error', where: 'find', error: 'block not found: ' + config.block })
      process.exit(4)
    }
    block = config.block !== undefined ? state.blocks.find((item) => item.block_id === config.block) : undefined
    if (block === undefined && config.find !== undefined) {
      block = state.blocks.find((item) => item.label === config.find)
      if (block !== undefined && config.create?.replace === true) {
        state.blocks = state.blocks.filter((item) => item.block_id !== block.block_id)
        block = undefined
      }
      if (block === undefined && config.create !== undefined) {
        state.seq = (state.seq ?? 1) + 1
        block = {
          block_id: 'block:' + state.seq,
          label: config.create.label,
          command: config.create.options.command,
          cwd: config.create.options.cwd,
          env: config.create.options.env,
          exited: false,
          cols: config.create.options.size?.columns ?? 80,
          rows: config.create.options.size?.rows ?? 24,
        }
        state.blocks.push(block)
        created = true
      }
    }
    if (block !== undefined) current = block.block_id
  })
  if (block === undefined) {
    emit({ type: 'error', where: config.find === undefined ? 'config' : 'find', error: 'terminal block not found' })
    process.exit(4)
  }
  // 尺寸是块的实际尺寸：刚建的块用调用方要的尺寸，重新附着的块用上次留下的尺寸。
  cols = block.cols ?? 80
  rows = block.rows ?? 24
  emit({
    type: 'ready',
    block_id: block.block_id,
    created,
    cols,
    rows,
    owner: 'fake-client',
    ...(block.exited ? { last_exit: { exit_code: block.exit_code ?? 0, error: 'exit status ' + String(block.exit_code ?? 0) } } : {}),
  })
  frame()
  if (block.exited) {
    // 附着到已经退出的块：报告退出码后同样把页签关掉。
    emit({ type: 'exited', exit_code: block.exit_code ?? 0, error: 'exit status ' + String(block.exit_code ?? 0) })
    withState((state) => {
      state.blocks = state.blocks.filter((item) => item.block_id !== block.block_id)
    })
    emit({ type: 'closed', by: 'self' })
    exitNow(0)
  }
  const late = Number(process.env.ZN_FAKE_REX_LATE_CAT ?? '0')
  if (late > 0) setTimeout(startCat, late)
  else startCat()
}

main()
