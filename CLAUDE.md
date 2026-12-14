# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository layout

This is a multi-project monorepo built around a shared Obsidian "Second Brain" vault. Four top-level pieces:

- **`JARVIS_Voice_Agent/`** — the main application: an Electron + TypeScript voice assistant (the bulk of the code lives here).
- **`obsidian-mcp-server/`** — a standalone MCP server (stdio) exposing read/write/append tools scoped to a vault directory. Spawned as a subprocess by JARVIS.
- **`Second_Brain/`** — the actual Obsidian vault (Markdown notes, `.obsidian/` config). This is *content*, not code. `MOC.md` at the vault root is the single entry point / Map of Content.
- **`claude.md`** (lowercase, repo root) — a *system-instructions prompt* for the PKM "Three-Brain" onboarding methodology, **not** developer guidance. Do not confuse it with this file. `SetupMCPServer/setup.cmd` is a scratch bootstrap script.

## Build & run

Each code project is independent (separate `package.json`, no workspace root). `obsidian-mcp-server` must be built before JARVIS can spawn it.

```bash
# obsidian-mcp-server (build first — JARVIS launches its compiled dist/index.js)
cd obsidian-mcp-server
npm install
npm run build          # tsc -> dist/
npm run dev            # tsx watch src/index.ts (standalone dev)

# JARVIS_Voice_Agent
cd JARVIS_Voice_Agent
npm install
cp .env.example .env   # then fill in keys (see below)
npm run dev            # electron-vite dev
npm run build          # electron-vite build -> out/
```

There is **no test runner and no linter configured** in either project. The one verification harness is `JARVIS_Voice_Agent/verify-teams.mts`, a manual end-to-end script that stands up the Teams pipeline against a mock Bot Framework channel (run with `tsx verify-teams.mts`).

### Gotcha: committed `node_modules` lose their exec bits

`obsidian-mcp-server/node_modules` is committed to git, which does **not** preserve the executable bit on the `.bin/` shims. On a fresh checkout, `npm run build` fails with `tsc: Permission denied` (and any other `.bin` tool likewise). Fix once per checkout:

```bash
chmod +x obsidian-mcp-server/node_modules/.bin/*
```

JARVIS's `node_modules` is **not** committed, so a normal `npm install` there produces correct symlinks and is unaffected.

### Python (local STT)

`JARVIS_Voice_Agent/python/whisper_server.py` runs `faster-whisper` locally. It expects a venv at `python/.venv` (invoked on Windows as `python/.venv/Scripts/python.exe` — see `stt.ts`). There is no `requirements.txt`; the only dependency is `faster-whisper`. This venv is dedicated to STT and is kept separate from `SCHEDULER_PYTHON_PATH` (the general-purpose interpreter used to run user-scheduled Python tasks).

### Platform note

JARVIS targets **Windows**: the scheduler shells out to Windows Task Scheduler (`schtasks`) and the whisper venv path uses `Scripts/python.exe`. The repo is currently checked out on Linux, so those paths won't resolve here.

## JARVIS architecture (the important part)

JARVIS is an Electron app. The **main process** (`src/main/`) holds all agent logic and API keys; the **renderer** (`src/renderer/`) is a thin HUD (waveform visualizer, transcript, push-to-talk) that talks to main only over IPC via the `window.jarvis` bridge defined in `src/preload/`.

### The four-agent delegation model

This is the core design and it is deliberate — read it before touching any `*-agent.ts` file:

- **JARVIS** (`claude-agent.ts`) is the orchestrator. It holds **no** underlying tools. It exposes exactly three tools to Claude — `consult_second_brain`, `consult_memory`, `consult_scheduler` — each of which forwards a natural-language prompt to a subagent.
- **Second Brain subagent** (`second-brain-agent.ts`) is the *only* code that touches the vault, via the MCP bridge (`read_note`/`write_note`/`append_note`).
- **Memory subagent** (`memory-agent.ts`) owns JARVIS's own memory (distinct from vault content): short-term in `memory/memory.md`, long-term in a SQLite DB — backend in `memory.ts`.
- **Scheduler subagent** (`scheduler-agent.ts`) owns scheduled-task CRUD + Task Scheduler registration — backend in `scheduler.ts`.

All four are built on one shared primitive: **`createToolLoopAgent` in `agent-loop.ts`** — a generic Claude tool-use loop (send → run `tool_use` blocks → feed results back → repeat until `end_turn`). If you add a subagent or a tool, wire it through this loop, don't reimplement the loop.

Key invariants:
- **Subagents have no cross-call memory.** JARVIS owns end-user continuity; each `consult()` spins up a *fresh* conversation and must receive a self-contained prompt. The persistent state (vault files, memory DB, task DB) lives on disk, not in agent history.
- **Singletons vs. per-conversation.** `secondBrain`/`memory`/`scheduler` are constructed **once** in `index.ts` (the composition root) and shared across both channels. Critically, `secondBrain` owns a single long-lived MCP subprocess connection that must never be duplicated. JARVIS's *orchestrator* agent, by contrast, is per-conversation: one for the voice channel (`ipc-handlers.ts`), one per Teams group chat (`teams-conversations.ts`).
- **`onToolCall` is forwarded through every layer** so nested subagent tool calls surface in the HUD transcript. It relies on a single-flight assumption (push-to-talk = one turn in flight).

### The scheduler safety gate

Scheduling a task is real, unsupervised code execution on the user's machine. The flow is intentionally two-step: `propose_task` only *stages* a task (schedule + full script) and returns an id; `confirm_task` is what actually writes the script and registers it. **Never confirm a task the user hasn't explicitly approved** — this rule is enforced by prompt in both `claude-agent.ts` and `scheduler-agent.ts`. Preserve it.

### Voice pipeline

`jarvis:converse` (IPC, in `ipc-handlers.ts`) is the real path: audio → **local faster-whisper** (`stt.ts`, persistent Python subprocess) → JARVIS turn → **Gemini TTS** (`tts.ts`, wraps raw PCM in a WAV header). `jarvis:converse-text` is a text-only debug fallback that skips STT/TTS. A TTS failure degrades to no-audio rather than failing the whole turn.

### Teams channel (optional)

Entirely gated behind `TEAMS_ENABLED=true`. It reuses the shared subagent singletons but gives each group chat its own orchestrator agent. Its config loader (`loadTeamsConfig`) deliberately **throws-and-is-caught** rather than fail-fast, so a broken/absent Teams setup never takes down voice. v1 is group-chat-only and silent unless @mentioned. See the extensive comment in `config.ts` on why "enabled" is a separate flag and can't be inferred from `TEAMS_BOT_APP_ID` presence (empty App ID = anonymous mode for local emulator testing).

## Configuration

All config is env-vars via `dotenv`, validated with Zod in `src/main/config.ts`. Config is split into **five independently-loaded schemas** (core / Gemini / Whisper / scheduler / Teams), each loaded lazily at the point it's first needed and cached. Core config **fails fast** (`process.exit(1)` with a named error) before any window opens; Teams is the deliberate exception (throws, caught by `index.ts`). When adding a config var, add it to the right schema and to `.env.example`, which documents every var with rationale.

## MCP server security

`obsidian-mcp-server/src/index.ts` requires `OBSIDIAN_VAULT_PATH` and gates every path through `safeResolve()`, which blocks directory traversal outside the vault root. Keep all filesystem access behind that helper. JARVIS passes the vault path into the subprocess env and sets `ELECTRON_RUN_AS_NODE=1` so the Electron binary runs the server as a plain Node script (see `mcp-client.ts`) — the bridge translates MCP tools 1:1 into Claude tool definitions via `listTools()` at connect time, so adding a tool server-side surfaces it automatically.
