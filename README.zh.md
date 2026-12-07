# dsh-plugin-zn-agent-client

[English](README.md) | 中文 | [更新日志](CHANGELOG.zh.md)

DeepSeek Harness（`dsh`）插件，提供三种能力：

1. **ACP 客户端** —— 在 DSH 会话内通过 [Agent Client Protocol](https://agentclientprotocol.com) 调用本机 CLI Agent（Claude Code、Qoder CLI、Kimi、Codex、Gemini CLI 等）：提供工具、`/znacp` 斜杠命令和子代理提供方。
2. **工作区看板** —— 浏览当前工作区的 DSH 与 CLI 会话、预览对话，查看或编辑工作区的 `AGENTS.md`。
3. **CLI Agent 视图** —— 在内嵌终端运行交互式 TUI（可点链接、拖拽选择、复制粘贴），管理独立会话（新建 / 历史 / 还原），打开外部终端，把 DSH 对话交接给新的 CLI 会话；终端还可以交给本机已安装的 Rex 或 herdr 运行。

当前版本：**0.4.0**。要求 DSH **>=0.2.2-rc.3**、Node.js **^22.19.0 或 >=24.0.0**；各 CLI Agent 需在本机单独安装并完成认证。

ACP 连接层移植自 [obsidian-agent-client](https://github.com/rait-09/obsidian-agent-client)，保留其关键行为：detached 进程组 spawn、NDJSON 传输、initialize 握手、带滚动 stderr 缓冲的静默失败检测、替换安全的进程退出守卫。

## 安装

三种方式任选其一。

### 插件页手动安装

1. Clone 本仓库，或记住 Git 地址 `https://github.com/bluesky8318/dsh-plugin-zn-agent-client.git`。
2. 打开 **设置 → 插件**，点 **添加插件**（`＋` 按钮）→ **安装第三方插件**。
3. 输入安装 spec —— 本地源码目录、上面的 Git 地址、或 npm 包名 —— 确认安装。
4. 在列表里启用 `dsh-plugin-zn-agent-client` 行。

### `dsh` 命令行安装

```sh
git clone https://github.com/bluesky8318/dsh-plugin-zn-agent-client.git
dsh plugin --profile desktop add /path/to/dsh-plugin-zn-agent-client
# 也可以直接从 Git 装：
dsh plugin --profile desktop add https://github.com/bluesky8318/dsh-plugin-zn-agent-client.git
```

这只把包装进 profile；装完还需在插件页启用。

### 让 DSH 智能体安装

在任意 DSH 会话里说一句即可，智能体会代为执行：

```text
请安装并启用插件 dsh-plugin-zn-agent-client：
从 GitHub 仓库 bluesky8318/dsh-plugin-zn-agent-client 安装 bundle。
```

（或指向本地 clone：`从本地目录 /path/to/dsh-plugin-zn-agent-client 安装 bundle 并启用`。）

智能体会使用 `plugin_manager` 工具（先 `install_bundle` 安装、再 `set_plugin` 启用），安装前会向你请求批准。

### 可选前置依赖：终端后端（Rex、herdr）

CLI Agent 视图可以把终端交给本机已有的终端复用器，插件只做交互层：默认**先试 Rex，再试 herdr**，都不可用时回落内置 PTY。两者都不是插件的强制依赖，**使用前需要按各自的官方说明自行安装；插件不会捆绑或代为安装**。终端右上角徽标显示 `rex`、`herdr` 或 `PTY`，悬停可查看会话信息或回落原因。

**选择用哪一个：** 打开 **设置 → 插件 → dsh-plugin-zn-agent-client → CLI Agent 视图 → 终端后端**，选「自动 / Rex / herdr / 内置 PTY」后保存。保存后对之后新开的终端生效，已打开的终端保持原来的后端；不需要重启 DSH。

#### Rex

1. 按 [Rex 官网](https://www.superlogical.com/rex) 安装 Rex，并保持 Rex 应用处于打开状态（Agent 终端运行在 Rex 的 server 里）。
2. 确认 CLI 可用：

```sh
rex version
```

目前已在 macOS 上通过 **rex 1.0.1（api revision 31）** 的真实集成验证。Rex 的 CLI 通常不在 `PATH` 里，插件会依次尝试宿主登录 shell 环境、`PATH`，以及默认安装位置 `~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex`；也可以用 `ZN_AGENT_REX_BIN` 指定。插件**不会代为启动 Rex server**：server 没在运行时直接换下一个后端（herdr / 内置 PTY），不会拉起任何窗口。

DSH 以规范化后的工作区路径（`realpath`）匹配各 Rex 会话根终端的工作目录：没有对应会话时在该目录新建会话，并保留会话自带的 root 终端；每个 Agent 是会话里的一个独立窗口，标签为 `DSH · Agent · 短哈希`。同目录的多个 Agent 共享一个会话、各占一个窗口，不会互相接管。Agent 退出后，最终画面和退出码先带回 DSH（显示“会话已结束”和“重启”按钮），随后 Rex 里对应的窗口自动关闭；关闭终端或重启 Agent 时只回收带 DSH 标签的那个窗口，不影响会话里的其他窗口，也不关闭 Rex server。插件**不嵌入 Rex UI**：你在 Rex 主窗口里看到的终端和 DSH 终端是同一个。

实现上每个 DSH 终端对应一个常驻的 `rex do`（Lua）桥接进程：它把 Rex 导出的屏幕快照转成增量补丁喂给 xterm，输入和尺寸调整都走 Rex 的 API，插件不自己实现终端底层。插件重载或 DSH 退出时桥接进程自行结束，Agent 继续在 Rex 里运行；重新打开同一会话时按 DSH 标签找回原窗口并带回历史画面。终端尺寸以 DSH 终端容器的拟合结果为准；在 Rex 里改动窗口大小（拖动、分屏）时 DSH 画面跟随 Rex 的实际尺寸。

#### herdr

herdr 后端：按 [herdr](https://herdr.dev) 官方安装说明自行安装后，先确认：

```sh
herdr --version
```

目前已在 macOS 上通过 **herdr 0.9.5（protocol 22）** 的真实集成验证。如果找不到可执行文件、server 无法启动或控制流连接失败，当前终端会回落到内置 PTY。

默认每次开新终端都会先探测并复用正在运行的 herdr **default** server；若尚未运行，插件会启动一个 headless server，并在插件重载或 DSH 退出后保留它。DSH 以规范化后的工作区路径（`realpath`）匹配 herdr workspace 中 pane 的启动目录：没有对应 workspace 时自动创建，保留一个普通 shell tab，再为 Agent 新建独立的 `DSH · Agent · 短哈希` tab；已有 workspace 时直接复用并新建 Agent tab。多个同目录 Agent 因此共享 workspace，但不会互相接管 pane；Agent 全部退出后，保留的 shell 会让新 workspace 继续存在。

`attach` 只重连当前 DSH 会话之前创建的 pane；new / continue / resume / restart 都新建 tab。关闭 Agent 只关闭对应 pane，不关闭 default server 或其他 tab；即使插件刚重载、宿主内存里已没有该终端，也会按稳定的 DSH 标签只找回并关闭自己的 pane。插件**不嵌入 herdr UI**，你在 herdr 主窗口看到的 workspace/tab 与 DSH 终端是同一个后端。PTY 与 pane 生命周期交给 herdr，DSH 继续负责 xterm 渲染、键盘输入、resize、scrollback 与 SSE 传输。Agent 退出时，DSH 会自动移除旧终端画面，显示“会话已结束”和“重启”按钮，不再只保留一份看似仍可输入的旧界面。若手工退出用于保留 workspace 的普通 shell，herdr 仍会按自身规则清理空 workspace。

也可以用环境变量选后端（设置页保持「自动」时才生效；设置页选了具体后端，以设置页为准）。环境变量需在启动 DSH 前设置，修改后重启 DSH：

| 变量 | 用途 |
|---|---|
| `ZN_AGENT_TERMINAL_BACKEND` | `auto`（默认）：rex → herdr → 内置 PTY；`rex` 或 `herdr`：只用指定的这一个，不可用时直接回落内置 PTY；`pty`：关闭外部后端，始终使用内置 PTY |
| `ZN_AGENT_REX_BIN` | 覆盖 rex 可执行文件 |
| `ZN_AGENT_HERDR_BIN` | 覆盖 herdr 可执行文件，例如 `/opt/homebrew/bin/herdr` |
| `ZN_AGENT_HERDR_SESSION` | 覆盖 herdr 会话名；默认空值即复用 `default`，仅在隔离测试等场景需要设置 |

裸命令 `rex` / `herdr` 会尽量通过宿主登录 shell 的环境解析，因此从 GUI 启动、自身 PATH 很短的 DSH 也能找到已安装的命令。两个外部后端目前都不支持 Windows，会自动使用 PTY。

## 配置

打开 **设置 → 插件 → dsh-plugin-zn-agent-client**（启动弹框的 ⚙ 按钮可直达本页）添加 agent，或修改 `cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-plugin-zn-agent-client
      config:
        agents:
          - id: qoder            # 工具与 /znacp 使用的句柄
            displayName: Qoder CLI
            command: qodercli
            args: ["--acp"]      # ACP 模式参数（工具 + /znacp）
          - id: kimi
            displayName: Kimi CLI
            command: kimi
            args: ["acp"]
          - id: claude-code
            displayName: Claude Code
            command: claude
            cliArgs: ["--dangerously-skip-permissions"]  # TUI 参数（CLI Agent 视图 / 外部终端）
        defaultAgent: qoder
        autoAllowPermissions: true   # 自动同意 ACP 权限请求
        logEvents: false             # 会话事件详细日志
        terminalBackend: auto        # CLI Agent 终端的底层：auto / rex / herdr / pty
```

每个 agent 可配：`id`、`displayName`、`command`、`args`（ACP 模式）、可选 `cliArgs`（TUI 模式）、`env`（JSON 对象）、可选 `apiKey`（`secretId` + `envVarName`，注入 agent 进程环境）。工作目录不按 agent 配置——始终跟随当前 DSH 工作区。

常见 ACP 入口：`claude-agent-acp`、`codex-acp`、`gemini --experimental-acp`、`opencode acp`、`kiro-cli acp`、`pi-acp`、`agy acp`、`qodercli --acp`、`kimi acp`。

### 设置页布局

设置页按三块折叠展示，默认收起：

- **ACP + CLI 配置**：Agent 名册、默认 Agent、权限自动批准与事件日志。
- **工作区项目配置**：指向看板内按工作区维护的配置页签；`AGENTS.md` 不是全局插件设置。
- **CLI Agent 视图**：终端后端（自动 / Rex / herdr / 内置 PTY）、Handoff 模式、接手说明和 LLM 网关配置，字段直接显示内置默认值。

### Handoff LLM 配置与凭据

LLM 摘要可选，默认关闭。在 **CLI Agent 视图** 分区配置：

| 设置 | 默认值 |
|---|---|
| `handoffLlm` | `false`（提取式摘要，不调用摘要 API） |
| `handoffTail` | 要求接手 Agent 列出未竟工作，并确认需要继续哪些工作的接手说明 |
| `handoffLlmBaseUrl` | `http://127.0.0.1:3425/v1` |
| `handoffLlmModel` | `group/smart-split` |
| `handoffLlmApiKeyEnv` | `MAGPIE_GATEWAY_KEY`，这是环境变量**名称**，不是密钥 |
| `handoffLlmPrompt` | 按任务目标、已完成、未完成与下一步、关键决定与原因、失败与教训组织的中文摘要提示词；设置页完整显示并可编辑 |

默认地址和模型适用于本机 Magpie 网关，插件不会安装该网关；也可替换为自己的 OpenAI 兼容 `/v1` 地址与模型。插件从 **DSH 宿主进程**的指定环境变量读取密钥，作为 Bearer Token；未设置时不发送鉴权头。请在启动 DSH 前安全注入环境变量，改变进程环境后重启 DSH。

不要把真实 API Key 写入 README 示例、`cordis.patch.yml`、被 Git 跟踪的 `env` 配置或提交记录。各 Agent 的 API Key 可通过已有的 `secretId` 引用与 `envVarName` 注入；Handoff 使用上面的环境变量名。LLM 模式会把对话文本发送到所配置的端点，该端点可能转发给远程服务商，确认前请留意敏感信息及服务条款。提取式摘要本身不调用 LLM，但接手的 CLI Agent 仍可能产生模型费用。

## 使用

### 会话内（ACP）

- **`/znacp`** —— 列出 agent（★ 为默认）；**`/znacp <agent> <消息>`** —— 向 agent 发一轮消息，自动延续它在当前工作区的最近会话；**`/znacp new <消息>`** —— 强制开新会话；**`/znacp sessions`** —— 列出最近会话。
- **工具**（由模型调用）：`list_acp_agents`、`call_acp_agent {agentId, prompt, sessionId?, newSession?}`（返回回复、会话 id、stop reason、token 用量；`sessionId` 接受完整 id、唯一前缀或 `latest`）、`list_acp_sessions`。
- 委派类插件可通过 `acp` **子代理提供方** 路由工作。

### CLI Agent 视图

在会话区打开视图 tab，从下拉里选 agent（状态点实时：绿 = 运行中）。切换 agent 不会关掉已开的会话；`＋新会话` 开新的；历史弹层可以把过去的会话还原到它自己的工作区。终端默认优先运行在 Rex 窗口中（其次 herdr pane），都不可用时使用真实 PTY；想固定用某一个，在设置页「CLI Agent 视图 → 终端后端」里选。三种后端下的终端交互一致：完整 TUI 交互、尺寸自适应、WebGL 渲染；链接、选择与复制的用法见下文。外部终端按钮可在 Terminal/iTerm2/Ghostty 里打开同一个 agent。

**按会话隔离。** 终端实例按「DSH 会话 × agent」为键：会话 A 和会话 B 各自驱动独立 CLI，切回 A 即恢复 A 的活终端（Rex 窗口、herdr pane 或 PTY 在宿主侧保活）。

#### 终端里的链接、选择与复制

三种终端后端（Rex、herdr、内置 PTY）的交互方式相同：

| 操作 | 怎么做 |
|---|---|
| 打开链接 | 悬停显示完整地址，单击即打开。支持 OSC 8 超链接和纯文本的 `http(s)://` 地址；其它协议会被拦截并在视图里提示 |
| 选中文字 | 直接拖拽。会话栏的「拖拽选择」开关默认开启，即使 TUI（claude、codex、lazygit 等）接管了鼠标也能选；关掉后按住 ⌥（macOS）或 Shift 拖拽。没有选区时单击仍会传给 TUI，它的按钮和菜单照常可点 |
| 复制 | ⌘C（macOS）或 Ctrl+Shift+C。没有选区时按键照常发给程序，Ctrl+C 仍然是中断 |
| 粘贴 | ⌘V / Ctrl+V，或 Ctrl+Shift+V（直接读取剪贴板） |
| 全选 | ⌘A（macOS），或右键菜单里的「全选」 |
| 右键菜单 | 复制 / 全选 / 粘贴；点击别处或按 Esc 关闭 |

复制成功、复制或粘贴失败、链接被拦截时，视图里会给出一条提示。

### 工作区看板

在工作区行菜单中打开 **CLI Agent看板**。看板跟随所选工作区，提供四个页签：

- **DSH 会话**：搜索、排序、按状态筛选；点击行查看原生只读对话预览，用显式打开按钮进入真实会话。预览定位到最新消息，并支持历史分页。
- **CLI 会话**：按 Agent 浏览历史，预览支持的对话记录（助手回复以 Markdown 渲染），复制恢复命令或打开外部终端。要在 CLI Agent 视图恢复，可把命令粘贴到该视图；看板不会自动把 CLI 会话关联到 DSH 会话。
- **工作区配置**：查看、创建或编辑 `AGENTS.md`，并提供 Markdown 预览。
- **分析**：预留占位，尚未实现分析功能。

插件不修改 DSH 会话日志或标题；早期实验性的侧栏会话座位集成已移除。

### Handoff DSH

1. 在 CLI Agent 视图选择接手 Agent，点击 **Handoff DSH**。
2. 查看生成的交接文档。提取式包含任务目标、可用的 goal/todo 状态及最多 40 条最近消息，并做长度限制。默认接手说明要求先列出未竟工作，再确认继续哪些任务。
3. 可选择 LLM 摘要。每次 LLM 请求前都会二次确认，提示费用与耗时；失败时回落提取式。
4. 确认交接后，新建 CLI 会话，并将文档作为首条提示词。Kimi 使用先创建、再恢复的两阶段流程。

预览弹窗不会因失去焦点、点击遮罩或按 Escape 而关闭，需使用关闭或取消控件显式关闭。窄屏工具栏会自动换行，不再挤压 Agent 选择器。

## 架构

- **宿主侧**（`src/index.ts`、`src/acp/`）：ACP 客户端管理（spawn + NDJSON + 握手 + 会话）、权限/终端管理器、会话索引、`/znacp` 命令、工具、子代理提供方、Rex/herdr/PTY 终端控制器 + `/api/zn-agent-client/*` SSE 路由、TypertRemote 服务。
- **客户端**（`src/client/`）：bundle 页配置表单、agent 启动弹框、CLI Agent 会话视图（agent 流 + 内嵌 xterm + 会话 UI）、外部终端桥。

## 开发

```sh
pnpm install --ignore-scripts
pnpm typecheck        # tsc --noEmit
pnpm test:unit        # vitest
pnpm build            # tsdown → lib/
pnpm smoke            # 对构建产物跑冒烟
pnpm test             # typecheck + 单测 + 构建 + 冒烟
```

真实二进制的 E2E 在 `test/e2e-qoder.mjs`（ACP）与 `test/e2e-plan-c.mjs`（PTY 路由）。可选的 herdr 生命周期测试使用 `/tmp` 下的隔离配置、唯一 herdr 会话，并在结束时清理 pane 与 server：

```sh
ZN_HERDR_LIVE=1 ZN_HERDR_BIN="$(command -v herdr)" pnpm vitest run tests/herdr-live.spec.ts
```

Rex 的生命周期测试会自己启动一个隔离的 rex server（临时 socket，结束时关闭），不会碰你正在使用的 Rex 会话：

```sh
ZN_REX_LIVE=1 ZN_REX_BIN="$(command -v rex)" pnpm vitest run tests/rex-live.spec.ts
```

构建产物（宿主实际加载的 `lib/index.js`）+ 真实 Rex 的端到端在 `test/rex-bundle.mjs`：同样只连临时 socket 上的隔离 rex server，像浏览器端一样打 open / stream / input / close，验证内嵌的桥接脚本打包后原样可用：

```sh
pnpm build && ZN_REX_LIVE=1 ZN_REX_BIN="$(command -v rex)" node test/rex-bundle.mjs
```

`ZN_REX_REAL_SERVER=1 pnpm vitest run tests/rex-real-server.spec.ts` 会连你**正在使用**的 Rex server 做一次受控验证：新建一个临时会话（`rex new`），在其中开一个 DSH 窗口、输入、改尺寸、退出并回收，结束时删除该临时会话，并断言其余会话的窗口结构前后一致。

设计文档：[docs/DESIGN.md](docs/DESIGN.md)。

## 许可

MIT
