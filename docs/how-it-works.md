# How it works

`cloud-acp` translates between standard [Agent Client Protocol (ACP)](https://agentclientprotocol.com) over stdio and the official vendor CLIs (`claude` and `codex`).

## Capabilities and limits

| Capability | Claude Cloud | Codex Cloud |
| --- | --- | --- |
| Start new session from ACP client | Yes (`claude --cloud` in PTY) | Yes (`codex exec --cloud --json`) |
| Model & effort picker in ACP | Yes (`opus`, `sonnet`, `haiku` + `low`–`max`) | CLI defaults |
| Stream tool calls & replies | `<1s` via hook relay, with `--teleport` fallback every ~20s | Streaming JSON events from `codex exec` |
| Native Allow/Deny approval cards | Yes via `PermissionRequest` hook -> ACP `session/request_permission` | CLI exits on approval required |
| Inline screenshots & images | Decoded from teleported `tool_result` blocks to `~/.cloud-acp/claude/media/` | N/A |
| Attach to existing session URL | Yes (`attach <url>` / `watch <url>`) | Adapter-started sessions only |
| Follow-up messages | Yes (`claude -p --cloud <id>`) + live/polled reply | Yes (`codex exec --cloud resume`) |
| `session/list` and `session/load` | Yes (full transcript replay) | Yes |
| Auto-list web/mobile sessions without URLs | Waiting on upstream CLI ([claude-code#102922](https://github.com/anthropics/claude-code/issues/102922)) | Not exposed by CLI |

## Transcript syncing without touching your working tree

When fetching transcripts for Claude Cloud, `cloud-acp` runs:

```sh
claude -p --teleport <session_id> --settings '{"disableAllHooks":true}' --output-format json '/cost'
```

inside a disposable `git clone --shared` directory. Running `/cost` downloads the session transcript without spending model tokens or modifying your local checkout. Both the temporary clone and the temporary `~/.claude/projects/.../<uuid>.jsonl` file are deleted immediately after reading (and on `SIGINT`/`SIGTERM`).

Delta tracking uses per-event keys (`syncedEventKeys`) rather than array lengths so sessions that compact mid-run continue streaming cleanly.

## Live hook & approval relay

1. Inside the cloud VM (`CLAUDE_CODE_REMOTE=true`), `.claude/hooks/cloud-acp-hook.mjs` reads `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET` from your Claude Cloud Environment variables.
2. Fire-and-forget hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Notification`, `Stop`) POST to `/hook/event` with a 5-second timeout so an offline Mac never slows the cloud VM.
3. `PermissionRequest` POSTs to `/hook/permission`. The local relay matches the session by `vmSessionId` or `(repo, branch)` and forwards the request over loopback SSE (`/internal/stream`) to the watching `cloud-acp` process, which sends ACP `session/request_permission` to your client.
4. Your Allow/Deny click resolves the held HTTP request with standard Claude Code `PermissionRequest` JSON output (`allow` / `deny`). If no local client is watching within 2.5 seconds (for example, your laptop is asleep), the relay returns `{}` so Claude Cloud falls back to `claude.ai/code`.

## Security model

- `/hook/*` endpoints require `Authorization: Bearer <secret>` checked with constant-time comparison (`crypto.timingSafeEqual`).
- `/internal/*` endpoints only accept direct loopback connections (`127.0.0.1` / `::1`), reject any proxied headers (`X-Forwarded-For`, `Forwarded`, `Tailscale-User-Login`, `CF-Connecting-IP`), and require `X-Cloud-Acp-Secret`.
- Committed repo hook files never contain secrets or personal URLs and exit `0` immediately whenever `CLAUDE_CODE_REMOTE !== "true"`.

## Note on T3 Code's "Run on" selector

T3 Code's **Run on** machine menu lists linked T3 Code servers running T3's own daemon. Third-party ACP adapters register in the **Model / Provider** picker instead, where they still support `delegate_task`, nested child threads, native approval cards, and automatic parent wakeup.
