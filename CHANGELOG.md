# Changelog

All notable changes to this project are documented in this file.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

English | [中文](CHANGELOG.zh.md)

## [Unreleased]

## [0.4.0] - 2026-12-07

### Added

- **Rex terminal backend** — CLI Agent view terminals can run in a locally installed Rex: one Rex session per DSH workspace (matched by the canonical workspace path against the root terminal’s cwd, created when missing) and one window per Agent (`DSH · Agent · short-hash`). A long-running `rex do` (Lua) bridge turns Rex screen snapshots into incremental xterm patches; input and resizing go through the Rex API. A plugin reload or DSH exit only ends the bridge, the Agent keeps running in Rex, and reopening finds the window by its label and restores the history. The Rex UI is not embedded and the plugin never starts the Rex server. Validated on macOS with rex 1.0.1 (api revision 31).
- **herdr terminal backend** — reuses the running herdr **default** server (starting a headless one when needed and keeping it), matches or creates a workspace by canonical workspace path, and gives each Agent its own `DSH · Agent · short-hash` tab; closing removes only the plugin’s own pane, also right after a plugin reload. Validated on macOS with herdr 0.9.5 (protocol 22).
- **Terminal backend selection** — Rex → herdr → built-in PTY by default, with automatic fallback. Pin one on the settings page (CLI Agent view → Terminal backend; applies to terminals opened afterwards, no restart) or through `terminalBackend` / `ZN_AGENT_TERMINAL_BACKEND` (`auto` / `rex` / `herdr` / `pty`, only while the setting is Auto); `ZN_AGENT_REX_BIN` and `ZN_AGENT_HERDR_BIN` override the executables. A badge in the terminal’s upper-right corner shows the backend in use; hover it for session details or the fallback reason.
- **Terminal links, selection and copy/paste** — OSC 8 hyperlinks and plain-text `http(s)` addresses can be hovered and clicked (other schemes are blocked with a notice); **Drag to select** is on by default, so dragging selects even inside TUIs that capture the mouse, while a click that selects nothing still reaches the program; ⌘C / Ctrl+Shift+C copy (without a selection the key is passed through, so Ctrl+C still interrupts), Ctrl+Shift+V pastes, ⌘A selects all; a right-click menu offers copy / select all / paste.

### Changed

- Neither external backend supports Windows yet; both fall back to the built-in PTY when unavailable. Bare `rex` / `herdr` commands are resolved through the host’s login-shell environment where possible, so a GUI-launched DSH finds them.
- Both READMEs now cover the Rex / herdr prerequisites, backend selection, environment variables and terminal interaction.

### Fixed

- After an Agent exits, the CLI Agent view no longer keeps a stale terminal that still looks interactive; it shows **Session ended** with a **Restart** button.
- With the Rex backend, an Agent’s window now closes by itself once its final screen and exit code have been brought back to DSH, instead of staying open in Rex.
- Text near the cursor can be selected again after opening the context menu (xterm had left its hidden input layer there, swallowing later mouse presses).
## [0.3.0] - 2026-11-19

### Added

- **Workspace board** — workspace-menu entry with DSH sessions, CLI sessions, workspace configuration, and a reserved analysis tab; follows the selected workspace.
- **Native DSH conversation preview** — read-only host rendering through `SessionProvider`, with an explicit button to open the session, history pagination, and latest-message positioning.
- **CLI history preview and resume** — supported transcript previews with Markdown assistant replies, resume-command copying, external-terminal launch, and paste-to-resume in the CLI Agent view.
- **Workspace `AGENTS.md` editor** — view, create, edit, and preview Markdown from the board.
- **Handoff DSH** — preview a DSH session snapshot and send it as the initial prompt of a fresh CLI session; extractive summaries include goals, todos, and recent messages; Kimi uses a create-and-resume flow.
- **Optional LLM handoff summary** — configurable OpenAI-compatible gateway, model, API-key environment-variable name, system prompt, and handoff instructions; explicit cost/time confirmation before each request and extractive fallback on failure.
- **Per-session CLI instances** — every DSH session gets its own CLI agent instance (PTY key `DSH-session:agent`); switching sessions restores that session's live terminal (the PTY stays alive host-side).

### Changed

- Settings are grouped into three initially collapsed sections: ACP + CLI, workspace project configuration, and CLI Agent view. Handoff defaults are displayed directly in the form.
- Default handoff instructions ask the receiving agent to list unfinished work and confirm which tasks to continue.
- Declared DSH compatibility as `>=0.2.2-rc.3` and updated client development dependencies to `0.2.2-rc.5` (locale remains `0.1.7-rc.2`).
- Expanded both READMEs with board and handoff usage, requirements, configuration defaults, and credential-handling guidance.

### Fixed

- Handoff preview no longer dismisses on focus loss, backdrop clicks, or Escape; explicit close/cancel controls are required.
- Narrow CLI toolbars wrap rather than crushing the agent selector; the resume input uses flexible sizing.
- Bounded board preview height restores scrolling and pagination; workspace-menu registration and workspace-registry injection are wired to the host lifecycle.

### Removed

- Experimental workspace-sidebar integration (real-DSH-session seats, `＋CLI 会话` button, sidebar decorations, session-title pinning). Appending turn-structured events to a live session log violates the session format invariants and can corrupt session loading; the plugin no longer touches DSH session logs or titles at all.

## [0.2.0] - 2026-11-17

### Added

- **CLI Agent conversation view** — an embedded terminal (xterm.js + WebGL addon) in the main conversation area that runs local CLI agents (`qodercli`, `kimi`, `claude`, `codex`, …) on a plugin-owned PTY (host `subprocess.spawnTerminal` → SSE routes → client xterm).
- **Session management in the view** — agent dropdown with live status dots (green = PTY running), `＋新会话` for a fresh session, history popover listing per-agent × current-workspace sessions with real first-message titles and local timestamps, resume with the session's own worktree.
- **`/znacp` slash command** — agent list (★ marks the default), one-shot prompts with automatic session continuation, `sessions` subcommand, `new` prefix to force a fresh session; session-id prefixes accepted anywhere a session is referenced.
- **ACP tools** — `list_acp_agents`, `call_acp_agent` (session resume by id/prefix/`latest`, `newSession` flag, stop reason + token usage), `list_acp_sessions`; auto-resume keeps per-agent × cwd session handles in the profile's plugin-data directory.
- **Subagent provider `acp`** — the ACP capability exposed on `ctx.subagents` for delegation-side routing.
- **External terminal** — host tool `open_agent_in_external_terminal` (macOS Terminal / iTerm2 / Ghostty via osascript) and an "open in external terminal" button in the CLI Agent view, driven by a hand-built TypertRemote bridge (`znAgentClient/openExternal`).
- **Settings deep-link** — the launcher's ⚙ button opens the plugin's own bundle page via the host `pluginNavigation.openBundle` API.
- **Settings UI** — agents CRUD form rendered on the bundle page (`plugins.bundle.config`): per-agent ACP args, CLI launch args (`cliArgs`), env JSON, optional API-key fields; `defaultAgent`, `autoAllowPermissions`, `logEvents` toggles.
- **Launcher popup** — bottom-left anchored ACP agent picker with copy-to-clipboard `/znacp <agent> ` snippets, focus-leave/Escape/outside-click dismissal, sticky header.

### Changed

- Working directory always follows the current workspace — per-agent `workingDirectory` was removed from the config schema (cwd resolves from the live session, falling back to the process cwd).
- CLI agents launch through a login shell (`<shell> -il -c '<launch line>'`); CLI exit takes the PTY down, so no dangling shells are left behind.
- The host's resident message composer is hidden while the CLI Agent view is active (restored on tab switch).
- Plugin-spawned processes are marked with `ZN_AGENT_CLIENT_OWNED=1` in their environment.

### Fixed

- Route and service wiring on the long-lived plugin context (reference pattern), with self-healing route re-registration across plugin reloads.
- Session resume failures: live session object resolution (`snapshotEvents` crash), inactive-context reads, resume spawning in the wrong worktree.
- History listing: real first-message titles, current-workspace filtering, empty (unresumable) sessions dropped.
- Terminal layout: fit before connect so the TUI fills the view; height reference uses the host viewport band var (no page-height runaway); host width handles hidden while the view is active.
- Connecting-state deadlock: the terminal container renders while snapshots are loading.

## [0.1.0] - 2026-11-17

### Added

- Initial ACP client release: `call_acp_agent` / `list_acp_agents` tools, `acp` subagent provider, session lifecycle (new / load / resume), permission manager with auto-allow, terminal manager, settings form and locale resources.
- ACP connection layer ported from [obsidian-agent-client](https://github.com/rait-09/obsidian-agent-client): detached process-group spawn, NDJSON transport, initialize handshake, silent-failure detection with a rolling stderr buffer, replacement-safe process exit guard.
- E2E suite driving real ACP binaries (`claude-agent-acp`, `qodercli --acp`, `kimi acp`).
