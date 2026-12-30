# CLI and configuration

## Commands

```sh
# Run as an ACP agent over stdio (used by T3 Code, Zed, Neovim, etc.)
cloud-acp claude
cloud-acp codex

# Run interactive terminal login (also invoked by ACP Terminal Auth)
cloud-acp claude --login
cloud-acp codex --login

# Automated setup and diagnostics
cloud-acp setup [--install] [--codex] [--force] [--dry-run] [--no-funnel] [--no-service] [--no-t3] [--no-skills]
cloud-acp doctor [--cwd <path>] [--json]

# Hook and approval relay daemon
cloud-acp relay [--port <n>] [--host 127.0.0.1] [--print-config]
cloud-acp relay install|uninstall|status

# Install secret-free Claude Cloud hooks into a repository
cloud-acp init-hooks [repo_path]

# Open, inspect, or watch existing and CI-triggered Claude Cloud sessions
cloud-acp open <url|session_id> [--cwd <path>] [--repo <owner/repo>] [--title <title>] [--dry-run]
cloud-acp watch-github [owner/repo] [--workflow <file>] [--failures-only] [--issues] [--watch [seconds]] [--register-only]
cloud-acp fetch <url|session_id> [--cwd <path>] [--json]
cloud-acp register <url|session_id> [--cwd <path>] [--repo <owner/repo>] [--title <title>]
cloud-acp list [--cloud] [--all] [--include-bridge] [--cwd <path>] [--json]
cloud-acp sync [--discover] [--all] [--watch [seconds]] [--dry-run]
cloud-acp t3-provider
```

## In-thread commands (Claude Cloud)

- `watch <url|session_id>` or `attach <url|session_id>` — attach to an existing cloud session as the first message of a thread and stream it until idle. Add `--unattended` after the URL to end the turn when the session is held on a request, instead of waiting for someone to answer it.
- `/sync` (or `/refresh`) — run a one-shot transcript delta fetch.
- `/watch [minutes]` — resume watching an active cloud session.
- Any other reply — sends a follow-up via `claude -p --cloud <session_id>` and streams the reply back into the same turn. Clicking **Stop** stops local watching without terminating the cloud VM.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLOUD_ACP_STATE_DIR` | `~/.cloud-acp` | Local session records, cached transcripts, materialized images, and relay secret |
| `CLOUD_ACP_WORKSPACE_ROOTS` | `cwd`, `~/.t3/projects`, `~/Projects`, `~/Code`, `~/dev`, `~/src`, `~/workspace`, `~/repos` | Colon-separated folders scanned when mapping `owner/repo` slugs to local checkouts |
| `CLOUD_ACP_AUTO_BRANCH` | `0` (`1` via `setup --install`) | Start each new Claude Cloud session on its own isolated `claude/acp-<slug>-<hex>` branch for safe parallel runs |
| `CLOUD_ACP_CLAUDE_MODEL` | `opus` | Default Anthropic model for new Claude Cloud sessions |
| `CLOUD_ACP_CLAUDE_EFFORT` | `high` | Default reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`) |
| `CLOUD_ACP_CLAUDE_MODELS` | `opus,sonnet,haiku` | Optional comma-separated `id=Label` entries for the ACP model picker |
| `CLOUD_ACP_CLAUDE_ENV` / `CLOUD_ACP_CLAUDE_ENVS` | unset | Default self-hosted/cloud environment ID (`ccpool_...`) or comma-separated `id=Label` list exposed in the ACP environment picker (`--environment`) |
| `CLOUD_ACP_DISABLE_SESSION_NAME` | `0` | Set to `1` to skip passing `-n <title>` when starting new Claude Cloud sessions |
| `CLOUD_ACP_DISABLE_CLOUD_RPC` | `0` | Set to `1` to bypass `claude`'s built-in `stream-json` cloud control requests and use `--teleport` only |
| `CLOUD_ACP_RPC_TIMEOUT_MS` | `35000` | Timeout (ms) for each Claude Cloud control RPC request |
| `CLOUD_ACP_CODEX_MODEL` / `CLOUD_ACP_CODEX_MODELS` | `default` | Optional default or comma-separated `id=Label` models for Codex Cloud (`--model`) |
| `CLOUD_ACP_CODEX_EFFORT` | `default` | Optional reasoning effort for Codex Cloud (`low`, `medium`, `high`, `xhigh`) |
| `CLOUD_ACP_CODEX_ENV` / `CLOUD_ACP_CODEX_ENVS` | unset | Saved Codex Cloud environment ID or comma-separated `id=Label` list (`--env`) |
| `CLOUD_ACP_CODEX_ENV_FLAG` | `--env` | Override the Codex CLI environment flag (set `--cloud-env` for older Codex builds) |
| `CLOUD_ACP_POLL_MS` | `20000` | Base transcript poll interval (ms) when hooks are inactive (backs off gently during quiet stretches with jitter) |
| `CLOUD_ACP_HOOK_POLL_MS` | `60000` | Background transcript poll interval (ms) while live hooks are active |
| `CLOUD_ACP_WATCH_MINUTES` | `0` (until the session finishes) | Maximum watch duration per turn before pausing |
| `CLOUD_ACP_LAUNCH_MINUTES` | `15` | How long a launch keeps retrying when GitHub or Claude Cloud does not answer in time |
| `CLOUD_ACP_CLAUDE_PERMISSION_MODE` | `auto` | Permission mode for new Claude Cloud sessions; `default` leaves it to the account setting |
| `CLOUD_ACP_ALLOW_NO_REPO` | `0` | Set to `1` to allow a Claude Cloud launch from a folder that is not a GitHub checkout |
| `CLOUD_ACP_WAIT_REPLY` | `1` | Set to `0` to return immediately after queuing follow-ups |
| `CLOUD_ACP_FULL_PROMPT` | `0` | Set to `1` to display long initial cloud briefs verbatim instead of compacting to 4 lines |
| `CLOUD_ACP_RELAY_URL` / `CLOUD_ACP_RELAY_PORT` | `http://127.0.0.1:47891` | Local hook & approval relay endpoint |
| `CLOUD_ACP_HOOK_SECRET` | `~/.cloud-acp/relay-secret` | Bearer secret shared between the local relay and Claude Cloud Environment variables |
| `CLOUD_ACP_DISABLE_RELAY` | `0` | Set to `1` to disable local relay subscription and use polling only |
| `CLOUD_ACP_CLAUDE_BIN` / `CLOUD_ACP_CODEX_BIN` / `CLOUD_ACP_T3_BIN` / `CLOUD_ACP_GH_BIN` | `claude` / `codex` / `t3` / `gh` | Override CLI binary paths |
| `CLOUD_ACP_T3_PROVIDER` | auto-detected | Override the T3 Code provider instance ID |
