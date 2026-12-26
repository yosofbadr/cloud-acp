# Cloud ACP

Run **Claude Code Cloud** (`claude.ai/code`) and **Codex Cloud** sessions directly inside any [Agent Client Protocol (ACP)](https://agentclientprotocol.com) client — including **T3 Code**, **Zed**, and ACP-compatible Neovim or JetBrains plugins.

Start cloud tasks, stream tool calls and replies back into your local thread, attach to existing or CI-triggered `claude.ai/code/session_...` links, and send follow-up prompts without switching back to the browser.

## Why

Cloud coding sessions keep running when your laptop sleeps and offload heavy test suites to vendor VMs, but they normally live in a separate web tab with no visibility in your local editor or control plane. `cloud-acp` bridges the official vendor CLIs (`claude` and `codex`) over standard ACP stdio so cloud sessions show up as regular threads in your app.

## Requirements

- **Node.js 22+** on macOS or Linux (Windows works under WSL)
- **Claude Cloud**: [Claude Code CLI](https://code.claude.com) signed in with `claude auth login` and GitHub connected
- **Codex Cloud**: Codex CLI build with `codex exec --cloud` signed in with `codex login`
- Optional: `t3` CLI (for `cloud-acp open`, `sync`, and `watch-github`) and `gh` CLI (for `watch-github`)

## Quick start

### Option A — Let T3 Code set it up for you (easiest)

Open a thread in **T3 Code** and tell your agent:

> Set up `https://github.com/yosofbadr/cloud-acp` for me (follow its `skills/setup-cloud-acp/SKILL.md`).

Or install and run the one-command installer yourself:

```sh
npm install -g cloud-acp
cloud-acp setup --install
cloud-acp doctor
```

`cloud-acp setup --install` automatically:
1. Installs and starts the local hook & approval relay (`launchd` on macOS, `systemd --user` on Linux).
2. Enables Tailscale Funnel on port `10000` if Tailscale Funnel is available (or prints the 1-line `cloudflared` command).
3. Registers **Claude Cloud** in T3 Code (`~/.t3/userdata/settings.json`) with Claude's orange accent badge (`#d97757`), Anthropic models (`Claude Opus`, `Claude Sonnet`, `Claude Haiku`), and reasoning effort (`Low`–`Max`) right in T3 Code's model picker. Pass `--codex` to also register **Codex Cloud** as a separate entry.
4. Installs the bundled `claude-cloud` skill so T3 Code agents delegate cloud work via native `delegate_task` child threads with automatic parent wakeup.

Then paste the two printed env vars (`CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET`) once into `https://claude.ai/code` -> **Environment settings**, and run `cloud-acp init-hooks` inside any repo where you want `<1s` streaming and native Allow/Deny cards.

### Manual setup — T3 Code

1. Open **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Set:
   - **Executable**: `cloud-acp` (or `npx`, or absolute path to `node`)
   - **Arguments**: `claude` (or `-y`, `cloud-acp`, `claude` with `npx`; or `/path/to/cloud-acp/src/cli.mjs`, `claude` with `node`)
   - **Name**: `Claude Cloud`
3. Repeat with `codex` as the final argument if you also want **Codex Cloud**.

> If T3 Code runs as a background service with a minimal `PATH`, add `CLOUD_ACP_CLAUDE_BIN` (for example `/Users/user/.local/bin/claude`) in the provider's environment variables.

### Model & reasoning effort picker

`cloud-acp claude` advertises Anthropic models (`opus`, `sonnet`, `haiku`, plus any custom IDs in `CLOUD_ACP_CLAUDE_MODELS`) and reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`) over standard ACP `configOptions`. In T3 Code, pick **Claude Cloud** in the model picker, select your Anthropic model and effort level, and `cloud-acp` passes `--model` and `--effort` straight to `claude --cloud`.

*(Note: T3 Code's "Run on" machine selector lists linked T3 remote servers, so third-party ACP adapters appear in the model/provider picker rather than "Run on".)*

### Zed

Add to `~/.config/zed/settings.json`:

```json
{
  "agent_servers": {
    "Claude Cloud": {
      "command": "npx",
      "args": ["-y", "cloud-acp", "claude"]
    }
  }
}
```

### Other ACP clients

Any ACP v1 client (such as `codecompanion.nvim`, `avante.nvim`, or `agentic.nvim`) can spawn `cloud-acp claude` or `cloud-acp codex` over stdio.

## Using Claude Cloud threads

- **Start a new cloud session**: open a new thread using **Claude Cloud** and send your prompt. `cloud-acp` starts the cloud session, prints its `claude.ai/code` link, and streams tool calls, thinking, and assistant updates until the turn settles.
- **Attach or watch an existing session**: paste a `https://claude.ai/code/session_...` URL (or `watch <url>`) as the first prompt of a **Claude Cloud** thread. `cloud-acp` fetches its transcript inside a disposable `--shared` git clone (never touching your working tree or spending model tokens) and keeps polling if the cloud session is still running.
- **Send follow-ups**: reply normally in the thread to queue a follow-up via `claude -p --cloud <session_id>` and stream the reply back into the same turn. Clicking **Stop** stops local polling without terminating the cloud VM.
- **Manual refresh**: send `/sync` for a one-shot delta fetch or `/watch [minutes]` to resume polling.
- **Import history**: ACP clients that support `session/list` and `session/load` (such as T3 Code's **List sessions → Import**) can browse registered sessions and replay full transcripts.
- **Screenshots and images**: images returned by `Read` or tool calls on the cloud VM are decoded from the transcript into `~/.cloud-acp/claude/media/` and rewritten to local paths so T3 Code and other ACP clients render them inline instead of showing broken remote `/tmp/...` links.

## Live approvals and sub-second streaming (hook bridge)

By default, `cloud-acp` polls Claude Cloud transcripts every ~20s via `--teleport`. To get **instant (<1s) tool streaming, native Allow/Deny permission cards right inside T3 Code (or any ACP client), and immediate turn-completion wakeups**, enable the built-in hook relay:

```sh
# 1. Start the local hook relay (binds 127.0.0.1:47891, generates ~/.cloud-acp/relay-secret)
cloud-acp relay

# 2. Expose 127.0.0.1:47891 over HTTPS (Tailscale Funnel gives a permanent URL)
tailscale funnel --bg --https=10000 http://127.0.0.1:47891
# Or with Cloudflare Tunnel:
# cloudflared tunnel --url http://127.0.0.1:47891

# 3. Install the secret-free Claude Cloud hook into your repository and push it
cloud-acp init-hooks /path/to/your/repo

# 4. Print the two env vars to paste into your Claude Cloud Environment (claude.ai/code)
cloud-acp relay --print-config
```

Set `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET` in your Claude Cloud Environment variables (`claude.ai/code` -> Environment settings). The committed `.claude/hooks/cloud-acp-hook.mjs` contains no secrets or URLs, no-ops locally (`CLAUDE_CODE_REMOTE != true`), and falls back cleanly to `claude.ai/code` whenever your laptop is offline.

## Triggered & CI sessions

### Open any cloud session from a script or skill

```sh
cloud-acp open https://claude.ai/code/session_01ExampleDemo1234567890 --title "Cloud: fix-tests"
```

This resolves the session's repository to your local checkout, registers it, and opens a live watching thread in T3 Code via `t3 thread start` (or refreshes it if already open).

### Watch GitHub Actions / CI cloud sessions

If your CI workflows or routines emit `https://claude.ai/code/session_...` URLs in commit statuses, check runs, workflow logs, or failure issues:

```sh
# Open failed CI cloud sessions from a workflow in T3 Code
cloud-acp watch-github example/my-app --workflow suites.yml --failures-only --issues

# Keep watching every 60 seconds
cloud-acp watch-github example/my-app --workflow suites.yml --failures-only --watch 60

# Register sessions for non-T3 ACP clients without calling `t3`
cloud-acp watch-github example/my-app --register-only
```

### Inspect or register from the terminal

```sh
cloud-acp fetch https://claude.ai/code/session_01ExampleDemo1234567890
cloud-acp register https://claude.ai/code/session_01ExampleDemo1234567890 --title "Nightly check"
cloud-acp list
cloud-acp sync --dry-run
```

## How it works and honest limits

| Capability | Claude Cloud | Codex Cloud |
| --- | --- | --- |
| Start new session from ACP client | Yes (`claude --cloud` in PTY) | Yes (`codex exec --cloud --json`) |
| Stream tool calls & replies into thread | Polling every ~20s via `claude -p --teleport ... '/cost'` in a disposable `--shared` clone | Streaming JSON events from `codex exec` |
| Attach to existing `claude.ai/code` URL | Yes (`attach <url>` / `watch <url>`) | Adapter-started sessions only |
| Follow-up messages | Yes (`claude -p --cloud <id>`) + auto-poll reply | Yes (`codex exec --cloud resume`) |
| `session/list` and `session/load` | Yes (full transcript replay) | Yes |
| Interactive approval prompts in ACP | Yes via hook bridge (`cloud-acp relay` + `init-hooks`); falls back to `claude.ai/code` link if offline | CLI exits on approval required |
| Auto-list web/mobile sessions without URLs | Waiting on upstream CLI support ([claude-code#102922](https://github.com/anthropics/claude-code/issues/102922)) | Not exposed by CLI |

Temporary `--shared` clones and temporary `~/.claude/projects` transcript files created during `--teleport` fetches are deleted immediately after reading (and on `SIGINT`/`SIGTERM`), so your local repo and transcript history stay clean.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLOUD_ACP_STATE_DIR` | `~/.cloud-acp` | Local session records and cached transcripts |
| `CLOUD_ACP_WORKSPACE_ROOTS` | `cwd`, `~/.t3/projects`, `~/Projects`, `~/Code`, `~/dev`, `~/src`, `~/workspace`, `~/repos` | Colon-separated folders scanned when mapping `owner/repo` slugs to local checkouts |
| `CLOUD_ACP_POLL_MS` | `20000` | Poll interval (ms) while watching a Claude Cloud turn |
| `CLOUD_ACP_WATCH_MINUTES` | `30` | Max watch duration per turn before pausing |
| `CLOUD_ACP_WAIT_REPLY` | `1` | Set to `0` to return immediately after queuing follow-ups instead of polling |
| `CLOUD_ACP_FULL_PROMPT` | `0` | Set to `1` to display long initial cloud briefs verbatim instead of compacting to 4 lines |
| `CLOUD_ACP_AUTO_BRANCH` | `0` | Set to `1` to start each new Claude Cloud session on its own isolated `claude/acp-*` branch (ideal for parallel `delegate_task` runs) |
| `CLOUD_ACP_CLAUDE_MODEL` / `CLOUD_ACP_CLAUDE_EFFORT` / `CLOUD_ACP_CLAUDE_MODELS` | `opus` / `high` / `opus,sonnet,haiku` | Default model/effort and optional comma-separated `id=Label` list for the ACP model picker |
| `CLOUD_ACP_RELAY_URL` / `CLOUD_ACP_RELAY_PORT` / `CLOUD_ACP_HOOK_SECRET` | `http://127.0.0.1:47891` / `~/.cloud-acp/relay-secret` | Local hook & approval relay address and Bearer token |
| `CLOUD_ACP_CLAUDE_BIN` / `CLOUD_ACP_CODEX_BIN` / `CLOUD_ACP_T3_BIN` / `CLOUD_ACP_GH_BIN` | `claude` / `codex` / `t3` / `gh` | Override CLI binary paths |
| `CLOUD_ACP_T3_PROVIDER` | auto-detected | Override the T3 Code provider instance ID |

## Development

```sh
npm ci
npm run check
npm test
```

## License

MIT — see [LICENSE](./LICENSE).
