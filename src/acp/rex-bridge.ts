/**
 * Rex 桥接脚本（Lua，跑在 `rex do` 进程里）和 stdout 帧解析。
 *
 * Rex 1.0.1 没有终端字节流出口（`rex block stream` 未实现），只能按时刻取
 * 「回滚 + 屏幕」的 format vt 快照。桥接脚本每个 DSH 终端跑一个进程：
 *   - 在进程内轮询 format vt（省掉每次 spawn），内容变了才向 stdout 吐一帧；
 *   - 输入走命名管道：脚本用 rex.exec.start 起 `cat fifo` 把管道流进来。同一个
 *     脚本里「阻塞读 stdin」会把定时器饿死（实测），所以输入与轮询必须分通道；
 *   - 配置全部走环境变量 ZN_REX_BRIDGE_CONFIG。`rex do -e CODE KEY=VALUE` 里
 *     含斜杠的值会被当成脚本路径（实测报 use -e or a script file, not both）。
 *
 * stdout 协议：小事件是一行 JSON；内容帧带字节长度前缀，避免给几百 KB 的 vt 做转义：
 *
 *   F <headBytes> <contentBytes>\n<headJson>\n<content>\n
 *
 * @module dsh-plugin-zn-agent-client/acp/rex-bridge
 */

/** 桥接脚本的配置（经 env JSON 传入）。 */
export interface RexBridgeConfig {
  session: string
  /** 已知块 id 时直接用；否则按 find 标签找，找不到再按 create 新建。 */
  block?: string
  find?: string
  create?: {
    window_label: string
    label: string
    options: Record<string, unknown>
    /** 找到同标签旧块时先关掉再新建（new / restart 语义）。 */
    replace?: boolean
  }
  fifo: string
}

/** 桥接脚本发来的一行事件（内容帧另带 content 正文）。 */
export interface RexBridgeEvent {
  type: 'frame' | 'ready' | 'geometry' | 'exited' | 'closed' | 'stopped' | 'warn' | 'error' | 'unknown'
  /** frame */
  content?: string
  cols?: number
  rows?: number
  alt?: boolean
  visible?: boolean
  /** frame：快照头部的模式序列，原样转发给镜像（括号粘贴、鼠标、应用光标键……） */
  modes?: string
  trimmed?: boolean
  cpu?: number
  bytes?: number
  /** ready */
  block_id?: string
  created?: boolean
  owner?: string | null
  last_exit?: { exit_code?: number; error?: string } | null
  /** exited */
  exit_code?: number
  error?: string
  /** closed */
  by?: 'self' | 'remote'
  where?: string
  line?: string
}

/** 单帧内容上限：截断后的尾部 + 一屏，留足余量。 */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024

/**
 * 把 stdout 字节流切成桥接事件。内容帧按字节长度切（vt 里的 CRLF 是内容的一部分，
 * 不能按行切）；其余行按 JSON 解析，解不出的事件原样上报，绝不静默丢。
 */
export class BridgeFrameReader {
  private buffer: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): RexBridgeEvent[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const events: RexBridgeEvent[] = []
    for (;;) {
      const nl = this.buffer.indexOf(10)
      if (nl < 0) break
      const head = this.buffer.subarray(0, nl).toString('utf8')
      if (!head.startsWith('F ')) {
        this.buffer = this.buffer.subarray(nl + 1)
        if (head.trim() === '') continue
        try {
          const parsed: unknown = JSON.parse(head)
          // rex do 在脚本返回后可能再打印一行返回值（如 null），不是事件。
          if (typeof parsed === 'object' && parsed !== null) events.push(parsed as RexBridgeEvent)
          else events.push({ type: 'unknown', line: head.slice(0, 200) })
        } catch {
          events.push({ type: 'unknown', line: head.slice(0, 200) })
        }
        continue
      }
      const parts = head.split(' ')
      const headLen = Number(parts[1])
      const contentLen = Number(parts[2])
      if (!Number.isSafeInteger(headLen) || !Number.isSafeInteger(contentLen) || headLen < 0 || contentLen < 0 || contentLen > MAX_FRAME_BYTES) {
        throw new Error('rex 桥接帧头无效：' + head.slice(0, 80))
      }
      const need = nl + 1 + headLen + 1 + contentLen + 1
      if (this.buffer.length < need) break
      const meta = JSON.parse(this.buffer.subarray(nl + 1, nl + 1 + headLen).toString('utf8')) as RexBridgeEvent
      const content = this.buffer.subarray(nl + 1 + headLen + 1, nl + 1 + headLen + 1 + contentLen).toString('utf8')
      this.buffer = this.buffer.subarray(need)
      events.push({ ...meta, content })
    }
    return events
  }
}

/**
 * 桥接脚本本体。它要嵌在 String.raw 模板里，所以 Lua 正文里不能出现反引号，
 * 也不能出现「美元符号紧跟花括号」。
 */
export const REX_BRIDGE_LUA = String.raw`local cfg = rex.json.decode(assert(os.getenv("ZN_REX_BRIDGE_CONFIG"), "missing ZN_REX_BRIDGE_CONFIG"))
local out = io.stdout
local T = "com.superlogical.terminal"
local session = cfg.session
local block = cfg.block
local FORMAT_BYTES = 360000
local TAIL_BYTES = 300000
local BLOB_BYTES = 983040
local HEAD_BYTES = 512
local HEARTBEAT = 5
local created = false
local cols, rows, owner = 0, 0, nil
local stopped, timer, interval = false, nil, 0
local lastKey = nil
local exitInfo, exitPolls, exitedSent = nil, -1, false
local pending = ""

local function emit(obj)
  out:write(rex.json.encode(obj), "\n")
  out:flush()
end

local function blockCall(method, args)
  args.session_id = session
  args.block_id = block
  return rex.block.call(T, method, args)
end

local function callRead(id, offset)
  return blockCall("blob_read", { id = id, offset = offset, max_bytes = BLOB_BYTES })
end

-- 会话里的全部终端块；列表调用本身失败时返回 nil。
local function listBlocks()
  local res, err = rex.session.list_blocks({ session_id = session })
  if type(res) ~= "table" then return nil, err end
  local list = res.blocks
  if type(list) ~= "table" then list = res end
  local found = {}
  for _, item in pairs(list) do
    if type(item) == "table" and type(item.block_id) == "string" then found[#found + 1] = item end
  end
  return found
end

local function findByLabel(label)
  local items = listBlocks()
  if items == nil then return nil end
  local best = nil
  for _, item in ipairs(items) do
    if item.label == label and (best == nil or item.block_id < best) then best = item.block_id end
  end
  return best
end

-- "yes" / "no" / "unknown"：列表调用失败时不贸然判定块已消失。
local function blockState()
  local items = listBlocks()
  if items == nil then return "unknown" end
  for _, item in ipairs(items) do
    if item.block_id == block then return "yes" end
  end
  return "no"
end

local function readSize()
  local s = blockCall("size", {})
  if type(s) == "table" and s.columns and s.rows then
    cols, rows, owner = math.floor(s.columns), math.floor(s.rows), s.owner
  end
end

-- 头部只可能是模式序列（CSI ?…h/l、制表位 CSI …g 之类）和调色板 OSC 4。模式序列
-- 原样保留（modes）转发给镜像：客户端也是 xterm，应用开了括号粘贴 / 鼠标 / 应用
-- 光标键，客户端就得跟着开，和 PTY / herdr 后端一致。alt / visible 是顺带读出的摘要。
local function splitHead(s)
  local i, n, alt, visible, modes = 1, #s, false, true, {}
  while i <= n and s:byte(i) == 27 do
    local b = s:byte(i + 1)
    if b == 91 then
      local j = i + 2
      while j <= n and not (s:byte(j) >= 0x40 and s:byte(j) <= 0x7e) do j = j + 1 end
      if j > n then break end
      local seq = s:sub(i, j)
      if not seq:match("^\27%[[0-9;<>=?]*[hlug]$") then break end
      modes[#modes + 1] = seq
      if seq == "\27[?1049h" or seq == "\27[?1047h" or seq == "\27[?47h" then alt = true end
      if seq == "\27[?25l" then visible = false elseif seq == "\27[?25h" then visible = true end
      i = j + 1
    elseif b == 93 and s:sub(i + 2, i + 3) == "4;" then
      local stop = s:find("\27\\", i + 2, true)
      local bel = s:find("\7", i + 2, true)
      if stop ~= nil and (bel == nil or stop < bel) then i = stop + 2 elseif bel ~= nil then i = bel + 1 else break end
    else
      break
    end
  end
  return table.concat(modes), alt, visible, s:sub(i)
end

-- 回滚太长时 format 只回开头一段（total 是原始字节数）；尾部另开 blob_read 取，
-- 丢掉第一个不完整行。取不到尾部时回 nil，由调用方顺序读全量兜底。
local function readTail(r)
  local total = tonumber(r.total)
  local offset = total and math.max(0, total - TAIL_BYTES) or #r.content
  if offset < #r.content then offset = #r.content end
  local parts, eof, budget = {}, false, 8
  while budget > 0 do
    budget = budget - 1
    local b = callRead(r.id, offset)
    if type(b) ~= "table" or type(b.data) ~= "string" then return nil end
    if #b.data > 0 then parts[#parts + 1] = b.data end
    offset = offset + #b.data
    if b.eof or #b.data == 0 then eof = true break end
  end
  if not eof then return nil end
  local content = table.concat(parts)
  if content == "" then return nil end
  local nl = content:find("\r\n", 1, true)
  if nl ~= nil then content = content:sub(nl + 2) end
  return content
end

local function readAll(r)
  local parts, offset, budget = { r.content }, #r.content, 64
  while budget > 0 do
    budget = budget - 1
    local b = callRead(r.id, offset)
    if type(b) ~= "table" or type(b.data) ~= "string" then return nil end
    if #b.data > 0 then parts[#parts + 1] = b.data end
    offset = offset + #b.data
    if b.eof or #b.data == 0 then return table.concat(parts) end
  end
  return nil
end

local function frame(body, cpu, modes, alt, visible, trimmed)
  local head = rex.json.encode({ type = "frame", cols = cols, rows = rows, modes = modes, alt = alt, visible = visible, trimmed = trimmed, cpu = cpu, bytes = #body })
  out:write("F ", #head, " ", #body, "\n", head, "\n", body, "\n")
  out:flush()
end

local function emitExited()
  if exitInfo ~= nil and not exitedSent then
    exitedSent = true
    emit({ type = "exited", exit_code = exitInfo.exit_code, error = exitInfo.error })
  end
end

local function finish(kind, by)
  -- 只收尾一次：block.close 若同步触发了 block_closed 事件，那边已经 finish 过了。
  if stopped then return end
  stopped = true
  if timer ~= nil then timer:cancel() end
  timer = nil
  emitExited()
  emit({ type = kind, by = by })
  rex.stop(0)
end

local poll
local function schedule()
  if stopped or timer ~= nil then return end
  timer = rex.after(interval, poll)
end

local function kick(nextInterval)
  interval = nextInterval or 0
  if timer ~= nil then timer:cancel() end
  timer = nil
  schedule()
end

poll = function()
  timer = nil
  if stopped then return end
  local t0 = os.clock()
  local r, err = blockCall("format", {
    format = "vt", max_bytes = FORMAT_BYTES,
    extra_cursor = true, extra_modes = true, extra_charsets = true, extra_style = true,
    extra_scrolling_region = true, extra_kitty_keyboard = true, extra_keyboard = true, extra_hyperlink = true,
  })
  local cpu = os.clock() - t0
  if type(r) ~= "table" then
    if blockState() ~= "no" then
      emit({ type = "warn", where = "format", error = tostring(err) })
      interval = 0.5
      schedule()
    else
      finish("closed", "remote")
    end
    return
  end
  local content = r.content or ""
  local trimmed = false
  if r.id ~= nil and r.id ~= 0 and not r.eof then
    local tail = readTail(r)
    if tail ~= nil then
      content, trimmed = tail, true
    else
      local all = readAll(r)
      if all == nil then
        emit({ type = "warn", where = "blob_read", error = "incomplete" })
        interval = 0.5
        schedule()
        return
      end
      content = all
    end
  end
  local modes, alt, visible, body = "", false, true, content
  if trimmed then
    -- 截断帧只有尾部、没有头部：另取开头一小段（实测约 5ms）读出模式序列，正文仍用尾部。
    local h = blockCall("format", { format = "vt", max_bytes = HEAD_BYTES, extra_modes = true })
    if type(h) == "table" and type(h.content) == "string" then modes, alt, visible = splitHead(h.content) end
  else
    modes, alt, visible, body = splitHead(content)
  end
  local key = modes .. body
  if key ~= lastKey then
    lastKey = key
    frame(body, cpu, modes, alt, visible, trimmed)
    interval = math.max(0.016, cpu * 4)
  else
    interval = math.min(math.max(0.25, math.min(2, cpu * 20)), math.max(0.016, interval) * 2)
  end
  if exitPolls >= 0 then
    exitPolls = exitPolls - 1
    if exitPolls < 0 then
      -- Agent 已退出、最终画面也已刷出：退出码和最终画面都已带回 DSH（那边留着最终画面、
      -- 显示「会话已结束」），Rex 里的页签到此关闭，不留一个空窗口挂着。
      -- 块是 keep-open 建的（exit.on_completion = false），Rex 不会自己收，必须在这里关。
      -- 确认块确实没了才报 by = "self"：宿主据此不再按标签兜底关块。
      pcall(rex.call, "block.close", { session_id = session, block_id = block })
      local gone = blockState() == "no"
      if not gone then emit({ type = "warn", where = "exit-close", error = "block still present after close" }) end
      finish("closed", gone and "self" or "remote")
      return
    end
    interval = math.max(interval, 0.03)
  end
  schedule()
end

local function handle(line)
  local cmd = rex.json.decode(line)
  local op = cmd.op
  if op == "write" then
    local w, werr = blockCall("write", { data = cmd.data })
    if type(w) ~= "table" then emit({ type = "warn", where = "write", error = tostring(werr) }) end
    kick()
  elseif op == "resize" then
    rex.session.own_block({ session_id = session, block_ids = { block }, mode = "take" })
    local ok, rerr = blockCall("resize", { columns = math.floor(tonumber(cmd.cols) or 0), rows = math.floor(tonumber(cmd.rows) or 0) })
    if ok == nil then emit({ type = "warn", where = "resize", error = tostring(rerr) }) end
    readSize()
    emit({ type = "geometry", cols = cols, rows = rows, owner = owner })
    kick()
  elseif op == "close" then
    rex.call("block.close", { session_id = session, block_id = block })
    finish("closed", "self")
  elseif op == "stop" then
    stopped = true
    emit({ type = "stopped" })
    rex.stop(0)
  else
    emit({ type = "warn", where = "command", error = "unknown op " .. tostring(op) })
  end
end

local attached, aerr = rex.session.attach({ session_id = session })
if attached == nil then
  emit({ type = "error", where = "attach", error = tostring(aerr) })
  rex.stop(3)
  return
end
if block == nil and cfg.find ~= nil then block = findByLabel(cfg.find) end
if block ~= nil and cfg.create ~= nil and cfg.create.replace then
  rex.call("block.close", { session_id = session, block_id = block })
  block = nil
end
if block == nil and cfg.create ~= nil then
  local w, werr = rex.session.new_window({
    session_id = session, focus = false, window_label = cfg.create.window_label,
    layout = { block = { flavor = "com.superlogical.terminal.shell", options = cfg.create.options, label = cfg.create.label } },
  })
  if type(w) ~= "table" or type(w.block_ids) ~= "table" or w.block_ids[1] == nil then
    emit({ type = "error", where = "new_window", error = tostring(werr) })
    rex.stop(4)
    return
  end
  block = w.block_ids[1]
  created = true
end
if block == nil then
  emit({ type = "error", where = "find", error = "terminal block not found" })
  rex.stop(4)
  return
end

rex.on("terminal.child_exited", function(ctx, ev)
  ev = ev or ctx
  if ev == nil or ev.block_id ~= block then return end
  local p = ev.payload or ev
  exitInfo = { exit_code = p.exit_code, error = p.error }
  exitPolls = 4
  kick(0.03)
end)
rex.on("block_closed", function(ctx, ev)
  ev = ev or ctx
  if ev == nil or ev.block_id ~= block then return end
  finish("closed", "remote")
end)
rex.on("terminal.size_changed", function(ctx, ev)
  ev = ev or ctx
  if ev == nil or ev.block_id ~= block then return end
  local p = ev.payload or ev
  cols, rows, owner = math.floor(p.columns or cols), math.floor(p.rows or rows), p.owner
  emit({ type = "geometry", cols = cols, rows = rows, owner = owner })
  kick()
end)

-- 输入通道：cat 把命名管道流进脚本（同一脚本里阻塞读 stdin 会饿死定时器）。
local reader = rex.exec.start({ "cat", cfg.fifo }, {
  stdout = function(text)
    pending = pending .. text
    local nl = pending:find("\n", 1, true)
    while nl ~= nil do
      local line = pending:sub(1, nl - 1)
      pending = pending:sub(nl + 1)
      local ok, herr = pcall(handle, line)
      if not ok then emit({ type = "warn", where = "command", error = tostring(herr) }) end
      nl = pending:find("\n", 1, true)
    end
  end,
  stderr = function() end,
  detach = true,
})
if reader == nil then
  emit({ type = "error", where = "fifo", error = "cannot start pipe reader" })
  rex.stop(5)
  return
end

readSize()
local proc = blockCall("process", {})
local lastExit = type(proc) == "table" and proc.last_exit or nil
emit({ type = "ready", block_id = block, created = created, cols = cols, rows = rows, owner = owner, last_exit = lastExit })
if lastExit ~= nil then
  exitInfo = lastExit
  exitPolls = 1
end
-- 心跳：宿主进程没了之后，下一次写 stdout 会失败，桥接随即退出，不留孤儿进程。
rex.every(HEARTBEAT, function()
  local ok, wrote = pcall(function() return out:write("\n") end)
  if not ok or not wrote then rex.stop(0) return end
  if not pcall(function() out:flush() end) then rex.stop(0) end
end)
schedule()
`

/** 一次性脚本（不带 -s）：scout 列出每个会话根终端块的 cwd；close 按标签关块。 */
export const REX_SCOUT_LUA = String.raw`local cfg = rex.json.decode(assert(os.getenv("ZN_REX_SCOUT_CONFIG"), "missing ZN_REX_SCOUT_CONFIG"))
local T = "com.superlogical.terminal"
local function blocksOf(sid)
  local res = rex.session.list_blocks({ session_id = sid })
  if type(res) ~= "table" then return {} end
  local list = type(res.blocks) == "table" and res.blocks or res
  local found = {}
  for _, item in pairs(list) do
    if type(item) == "table" and type(item.block_id) == "string" then found[#found + 1] = item end
  end
  table.sort(found, function(a, b) return a.block_id < b.block_id end)
  return found
end
local out
if cfg.op == "close" then
  local closed = {}
  local list = rex.call("session.list", {})
  for _, s in pairs(type(list) == "table" and list.sessions or {}) do
    local sid = s.session_id
    rex.session.attach({ session_id = sid })
    for _, b in ipairs(blocksOf(sid)) do
      local hit = false
      if cfg.label ~= nil then
        hit = b.label == cfg.label
      elseif cfg.prefix ~= nil then
        hit = type(b.label) == "string" and b.label:sub(1, #cfg.prefix) == cfg.prefix and b.label:sub(-#cfg.suffix) == cfg.suffix
      end
      if hit then
        rex.call("block.close", { session_id = sid, block_id = b.block_id })
        closed[#closed + 1] = b.block_id
      end
    end
    rex.session.detach({ session_id = sid })
  end
  out = { type = "closed", count = #closed, blocks = closed }
else
  local result = {}
  local list = rex.call("session.list", {})
  for _, s in pairs(type(list) == "table" and list.sessions or {}) do
    local sid = s.session_id
    rex.session.attach({ session_id = sid })
    local cwd
    for _, b in ipairs(blocksOf(sid)) do
      if cwd == nil and (b.flavor == T .. ".shell" or b.creator_name == T) then
        local p = rex.block.call(T, "process", { session_id = sid, block_id = b.block_id })
        if type(p) == "table" then
          if type(p.foreground) == "table" and type(p.foreground.cwd) == "string" then cwd = p.foreground.cwd
          elseif type(p.child) == "table" and type(p.child.cwd) == "string" then cwd = p.child.cwd end
        end
      end
    end
    rex.session.detach({ session_id = sid })
    result[#result + 1] = { session_id = sid, label = s.label, cwd = cwd }
  end
  out = { type = "sessions", sessions = result }
end
io.write(rex.json.encode(out), "\n")
return
`
