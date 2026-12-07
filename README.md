# dsh-plugin-zn-agent-client

English | [中文](README.zh.md) | [Changelog](CHANGELOG.md)

DeepSeek Harness (`dsh`) plugin with three capabilities:

1. **ACP client** — call local CLI agents (Claude Code, Qoder CLI, Kimi, Codex, Gemini CLI, …) over the [Agent Client Protocol](https://agentclientprotocol.com) from inside a DSH session: tools, a `/znacp` slash command, and a subagent provider.
2. **Workspace board** — browse DSH and CLI sessions in the current workspace, preview conversations, and view or edit the workspace's `AGENTS.md`.
3. **CLI Agent views** — run interactive TUIs in an embedded terminal with clickable links, drag-to-select and copy/paste, manage isolated sessions (new / history / resume), open an external terminal, hand off a DSH conversation to a new CLI session, and optionally run the terminal in a locally installed Rex or herdr.

Current release: **0.4.0**. Requires DSH **>=0.2.2-rc.3** and Node.js **^22.19.0 or >=24.0.0**; local CLI agents must be installed and authenticated separately.

The ACP connection layer is ported from [obsidian-agent-client](https://github.com/rait-09/obsidian-agent-client) and keeps its hard-won behaviours: detached process-group spawn, NDJSON transport, initialize handshake, silent-failure detection with a rolling stderr buffer, and a replacement-safe process exit guard.

## Install

Three ways to install; pick one.

### From the Plugins page (manual)

1. Clone this repo, or note the Git URL `https://github.com/bluesky8318/dsh-plugin-zn-agent-client.git`.
2. Open **Settings → Plugins** and click **Add plugin** (the `＋` button) → **Install a third-party plugin**.
3. Enter the install spec — a local source directory, the Git URL above, or an npm package name — and confirm.
4. Enable the `dsh-plugin-zn-agent-client` row in the list.

### From the `dsh` CLI

```sh
git clone https://github.com/bluesky8318/dsh-plugin-zn-agent-client.git
dsh plugin --profile desktop add /path/to/dsh-plugin-zn-agent-client
# …or straight from Git:
dsh plugin --profile desktop add https://github.com/bluesky8318/dsh-plugin-zn-agent-client.git
```

This adds the package into the profile; enable it on the Plugins page afterwards.

### Ask the DSH agent

Say it in any DSH session — the agent runs the install for you:

```text
请安装并启用插件 dsh-plugin-zn-agent-client：
从 GitHub 仓库 bluesky8318/dsh-plugin-zn-agent-client 安装 bundle。
```

(or point it at a local clone: `从本地目录 /path/to/dsh-plugin-zn-agent-client 安装 bundle 并启用`.)

The agent uses the `plugin_manager` tool (`install_bundle`, then `set_plugin` to enable) and will ask for your approval before installing.

### Optional prerequisites: terminal backends (Rex, herdr)

The CLI Agent view can hand its terminals to a terminal multiplexer that is already on your machine, so the plugin only provides the interaction layer: by default it **tries Rex first, then herdr**, and falls back to the built-in PTY when neither is available. Neither is a hard dependency — **install them separately following their official instructions; the plugin neither bundles nor installs them**. The badge in the terminal's upper-right corner shows `rex`, `herdr` or `PTY`; hover it for session details or the fallback reason.

**Choosing a backend:** open **Settings → Plugins → dsh-plugin-zn-agent-client → CLI Agent view → Terminal backend**, pick **Auto / Rex / herdr / built-in PTY**, and save. The choice applies to terminals opened after saving; terminals that are already open keep their current backend. No DSH restart is needed.

#### Rex

1. Install Rex from [the Rex website](https://www.superlogical.com/rex) and keep the Rex app open (Agent terminals run inside the Rex server).
2. Verify that the CLI works:

```sh
rex version
```

The integration is validated against **rex 1.0.1 (api revision 31)** on macOS. The Rex CLI is usually not on `PATH`; the plugin tries the host's login-shell environment, then `PATH`, then the default install location `~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex`. Set `ZN_AGENT_REX_BIN` to override it. The plugin **never starts the Rex server itself**: when the server is not running it simply moves on to the next backend (herdr / built-in PTY) and never opens a window.

DSH matches its canonical workspace path (`realpath`) against the working directory of each Rex session's root terminal. When no session matches it creates one in that directory and keeps the session's own root terminal; each Agent is a separate window in that session labelled `DSH · Agent · short-hash`. Agents in the same directory therefore share one session with one window each, without taking over each other. When an Agent exits, its final screen and exit code are brought back to DSH first (which shows **Session ended** with a **Restart** button) and the window in Rex then closes by itself. Closing the terminal or restarting the Agent removes only the window carrying the DSH label — never other windows in the session and never the Rex server. The plugin does **not** embed the Rex UI: the terminal you see in the Rex window and the DSH terminal are the same terminal.

Each DSH terminal is backed by one long-running `rex do` (Lua) bridge process. The bridge turns the screen snapshots exported by Rex into incremental patches for xterm; input and resizing go through the Rex API, so the plugin implements no terminal low-level plumbing of its own. On a plugin reload or DSH exit the bridge process ends by itself and the Agent keeps running in Rex; reopening the same session finds the original window by its DSH label and brings back its history. The terminal size follows the fitted size of the DSH terminal container; when the window is resized inside Rex (dragging, splitting), the DSH view follows the actual size in Rex.

#### herdr

For the herdr backend, install [herdr](https://herdr.dev) following its official instructions, then verify:

```sh
herdr --version
```

The integration is validated against **herdr 0.9.5 (protocol 22)** on macOS. If the executable is missing, the server cannot start, or the control stream fails to open, that terminal falls back to the built-in PTY.

By default the plugin probes for and reuses a running herdr **default** server for every new terminal. If none is running, it starts a headless server and leaves it running across plugin reloads and DSH exit. DSH matches its canonical workspace path (`realpath`) against the launch cwd of panes in herdr workspaces. For a missing workspace it keeps an ordinary shell tab and adds a separate `DSH · Agent · short-hash` tab; for an existing workspace it adds only the Agent tab. Agents in the same directory therefore share a workspace without taking over each other's panes, and the retained shell keeps a newly created workspace alive after every Agent exits.

`attach` reconnects only the pane previously created for that DSH session; new / continue / resume / restart create a fresh tab. Closing an Agent closes only its own pane, never the default server or unrelated tabs. Even immediately after a plugin reload, when the host no longer has the terminal in memory, the stable DSH label lets close find and remove only that Agent's own pane. The plugin does **not** embed the herdr UI: the workspace/tab visible in herdr and the DSH terminal share the same backend. herdr owns the PTY and pane lifecycle, while DSH keeps xterm rendering, keyboard input, resize, scrollback and SSE transport. When an Agent exits, DSH removes the stale terminal screen and shows **Session ended** with a **Restart** button instead of leaving an apparently interactive old CLI on screen. If you manually exit the ordinary shell that retains the workspace, herdr can still remove the empty workspace according to its own rules.

You can also choose a backend with an environment variable (it only applies while the setting is Auto; an explicit choice on the settings page wins). Environment variables must be set before launching DSH; restart DSH after changing them:

| Variable | Purpose |
|---|---|
| `ZN_AGENT_TERMINAL_BACKEND` | `auto` (default): rex → herdr → built-in PTY; `rex` or `herdr`: use only that backend and fall back straight to the built-in PTY when it is unavailable; `pty`: disable the external backends and always use the built-in PTY |
| `ZN_AGENT_REX_BIN` | Override the rex executable |
| `ZN_AGENT_HERDR_BIN` | Override the herdr executable, e.g. `/opt/homebrew/bin/herdr` |
| `ZN_AGENT_HERDR_SESSION` | Override the herdr session name; empty by default, meaning reuse `default` (set this only for isolation or testing) |

A bare `rex` or `herdr` command is resolved through the host's login-shell environment when possible, so a GUI-launched DSH can find installed commands even when its own PATH is minimal. Neither external backend supports Windows yet; both fall back to PTY there.

## Configure

Open **Settings → Plugins → dsh-plugin-zn-agent-client** (the launcher's ⚙ button deep-links straight to this page) and add agents, or patch `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-plugin-zn-agent-client
      config:
        agents:
          - id: qoder            # handle used by tools and /znacp
            displayName: Qoder CLI
            command: qodercli
            args: ["--acp"]      # ACP mode args (tools + /znacp)
          - id: kimi
            displayName: Kimi CLI
            command: kimi
            args: ["acp"]
          - id: claude-code
            displayName: Claude Code
            command: claude
            cliArgs: ["--dangerously-skip-permissions"]  # TUI args (CLI Agent view / external terminal)
        defaultAgent: qoder
        autoAllowPermissions: true   # auto-approve ACP permission requests
        logEvents: false             # verbose session-update logging
        terminalBackend: auto        # what hosts CLI Agent terminals: auto / rex / herdr / pty
```

Per agent: `id`, `displayName`, `command`, `args` (ACP mode), optional `cliArgs` (TUI mode), `env` (JSON object), optional `apiKey` (`secretId` + `envVarName`, injected into the agent process env). The working directory is not configured per agent — it always follows the current DSH workspace.

Typical ACP entry points: `claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`, `opencode acp`, `kiro-cli acp`, `pi-acp`, `agy acp`, `qodercli --acp`, `kimi acp`.

### Settings layout

The settings page has three collapsible sections, initially closed:

- **ACP + CLI configuration** — agent definitions, default agent, permission approval, and event logging.
- **Workspace project configuration** — directs you to the board's per-workspace configuration tab; `AGENTS.md` is not a global plugin setting.
- **CLI Agent view** — Terminal backend dropdown (Auto / Rex / herdr / built-in PTY), Handoff mode, handoff instructions, and LLM gateway settings. Built-in defaults are displayed in the fields.

### Handoff LLM settings and credentials

LLM summarization is optional and disabled by default. Configure these fields under **CLI Agent view**:

| Setting | Default |
|---|---|
| `handoffLlm` | `false` (extractive summary; no summarization API call) |
| `handoffTail` | Instructions asking the receiving agent to list unfinished work and confirm what to continue |
| `handoffLlmBaseUrl` | `http://127.0.0.1:3425/v1` |
| `handoffLlmModel` | `group/smart-split` |
| `handoffLlmApiKeyEnv` | `MAGPIE_GATEWAY_KEY` — an environment-variable **name**, not a key |
| `handoffLlmPrompt` | Chinese summary prompt covering goals, completed work, next steps, decisions, and lessons; fully visible and editable in settings |

The default address/model assumes a local Magpie gateway; the plugin does not install it. Replace them with your own OpenAI-compatible `/v1` endpoint and model if needed. The plugin reads the key from the named environment variable in the **DSH host process** and uses it as a Bearer token; if unset, the request is sent without an authorization header. Set the variable securely before starting DSH, and restart DSH after changing its environment.

Never put real API keys in README examples, `cordis.patch.yml`, tracked `env` configuration, or Git commits. Per-agent API keys can use the existing `secretId` reference plus `envVarName`; Handoff uses the environment-variable name above. LLM mode sends conversation text to the configured endpoint, which may forward it to a remote provider; review sensitive content and provider terms before confirming. Extractive summarization itself makes no LLM call, but the receiving CLI agent may still incur usage charges.

## Use

### In conversation (ACP)

- **`/znacp`** — list agents (★ = default); **`/znacp <agent> <message>`** — prompt an agent, automatically continuing its latest session in this workspace; **`/znacp new <message>`** — force a fresh session; **`/znacp sessions`** — list recent sessions.
- **Tools** (the model calls these): `list_acp_agents`, `call_acp_agent {agentId, prompt, sessionId?, newSession?}` (returns reply, session id, stop reason, token usage; `sessionId` accepts a full id, a unique prefix, or `latest`), `list_acp_sessions`.
- Delegation plugins can route work through the `acp` **subagent provider**.

### CLI Agent view

Open the view tab in the conversation area and pick an agent from the dropdown (live status dot: green = running). Sessions you started stay alive when you switch agents; `＋新会话` starts fresh; the history popover restores a past session in its own worktree. By default the terminal runs in a Rex window when available (or a herdr pane), and otherwise in a real PTY; to pin one of them, pick it under **CLI Agent view → Terminal backend** in the settings page. All three behave the same in use: full TUI interaction, resize-aware WebGL rendering, and the same link, selection and copy/paste behaviour (see below). The external-terminal button opens the same agent in Terminal/iTerm2/Ghostty.

**Per-session isolation.** Terminal instances are keyed `DSH session × agent`: session A and session B each drive their own CLI, and switching back to A restores A's live terminal (the Rex window, herdr pane or PTY stays alive host-side).

#### Links, selection and copy/paste in the terminal

All three backends (Rex, herdr, built-in PTY) behave the same way:

| Action | How |
|---|---|
| Open a link | Hover to see the full address, click to open. Both OSC 8 hyperlinks and plain-text `http(s)://` addresses work; other schemes are blocked and reported in the view |
| Select text | Just drag. The **Drag to select** toggle in the session bar is on by default, so dragging selects even when the TUI (claude, codex, lazygit, …) captures the mouse; turn it off and hold ⌥ (macOS) or Shift while dragging. A click that selects nothing still reaches the TUI, so its buttons and menus keep working |
| Copy | ⌘C (macOS) or Ctrl+Shift+C. With nothing selected the key goes to the program, so Ctrl+C still interrupts |
| Paste | ⌘V / Ctrl+V, or Ctrl+Shift+V (reads the clipboard directly) |
| Select all | ⌘A (macOS), or **Select all** in the context menu |
| Context menu | Copy / Select all / Paste; closes on an outside click or Esc |

A short notice appears in the view when copying succeeds, copying or pasting fails, or a link is blocked.

### Workspace board

Open **CLI Agent看板** from a workspace row's menu. The board follows the selected workspace and provides four tabs:

- **DSH sessions** — search, sort, and filter sessions; click a row for a native, read-only conversation preview. Use the explicit open button to switch to the actual session. The preview scrolls to the latest message and supports history pagination.
- **CLI sessions** — browse per-agent history, preview supported transcripts with Markdown assistant replies, copy a resume command, or open an external terminal. Paste the resume command into the CLI Agent view to resume there; the board does not automatically associate a CLI session with a DSH session.
- **Workspace configuration** — view, create, or edit `AGENTS.md`, with Markdown preview.
- **Analysis** — reserved placeholder; no analysis functionality yet.

The plugin does not modify DSH session logs or titles. The earlier experimental sidebar-seat integration has been removed.

### Handoff DSH

1. In the CLI Agent view, select the receiving agent and click **Handoff DSH**.
2. Review the generated document. Extractive mode includes the task goal, available goal/todo state, and up to 40 recent messages, with length limits. The default closing instructions ask the receiving agent to list unfinished work and confirm what to continue.
3. Optionally request an LLM summary. Every LLM request requires a second confirmation because it can cost money and take longer; failure falls back to the extractive summary.
4. Confirm the handoff to start a fresh CLI session with the document as its initial prompt. Kimi uses a two-stage create-and-resume flow.

The preview stays open when focus moves, when the backdrop is clicked, or when Escape is pressed; dismiss it explicitly with the close/cancel controls. Narrow toolbars wrap instead of compressing the agent selector.

## Architecture

- **Host** (`src/index.ts`, `src/acp/`): ACP client manager (spawn + NDJSON + handshake + sessions), permission/terminal managers, session index, `/znacp` command, tools, subagent provider, Rex/herdr/PTY terminal controller + SSE routes under `/api/zn-agent-client/*`, TypertRemote service.
- **Client** (`src/client/`): settings form on the bundle page, agent launcher popup, CLI Agent conversation view (agent stream + embedded xterm + session UI), external-terminal bridge.

## Development

```sh
pnpm install --ignore-scripts
pnpm typecheck        # tsc --noEmit
pnpm test:unit        # vitest
pnpm build            # tsdown → lib/
pnpm smoke            # smoke over built lib
pnpm test             # typecheck + unit + build + smoke
```

E2E against real binaries lives in `test/e2e-qoder.mjs` (ACP) and `test/e2e-plan-c.mjs` (PTY routes). The opt-in herdr lifecycle test uses an isolated config under `/tmp`, a unique herdr session, and cleans up its panes and server:

```sh
ZN_HERDR_LIVE=1 ZN_HERDR_BIN="$(command -v herdr)" pnpm vitest run tests/herdr-live.spec.ts
```

The opt-in Rex lifecycle test starts its own isolated rex server on a temporary socket (shut down afterwards) and never touches the Rex sessions you are using:

```sh
ZN_REX_LIVE=1 ZN_REX_BIN="$(command -v rex)" pnpm vitest run tests/rex-live.spec.ts
```

An end-to-end run of the built bundle (`lib/index.js`, the code the host actually loads) against a real Rex lives in `test/rex-bundle.mjs`. It also only talks to an isolated rex server on a temporary socket and drives open / stream / input / close the way the browser client does, which proves the embedded bridge script survives bundling unchanged:

```sh
pnpm build && ZN_REX_LIVE=1 ZN_REX_BIN="$(command -v rex)" node test/rex-bundle.mjs
```

`ZN_REX_REAL_SERVER=1 pnpm vitest run tests/rex-real-server.spec.ts` runs a controlled check against the Rex server you are **actually using**: it creates one temporary session (`rex new`), opens a DSH window in it, types, resizes, exits and reclaims the window, deletes that temporary session afterwards, and asserts the window structure of every other session is unchanged.

Design notes: [docs/DESIGN.md](docs/DESIGN.md).

## License

MIT
