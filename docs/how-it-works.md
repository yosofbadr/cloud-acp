# How it works

`cloud-acp` translates between standard [Agent Client Protocol (ACP)](https://agentclientprotocol.com) over stdio and official cloud coding agent CLIs and REST APIs through modular `CloudProvider` adapters under `src/providers/` (`claude`, `codex`, `cursor`, `jules`, `copilot`, `devin`).

See [providers guide](providers.md) for the full 6-provider capability matrix, authentication options, and investigated surfaces.

## Claude Cloud vs Codex Cloud details

| Capability | Claude Cloud | Codex Cloud |
| --- | --- | --- |
| Start new session from ACP client | Yes (`claude --cloud -n <title>` in PTY) | Yes (`codex exec --cloud --json`) |
| Model, effort & environment picker in ACP | Yes (`opus`, `sonnet`, `haiku`, `low`–`max`, `ultracode`, optional `--environment`) | Models and effort levels reported by the local Codex CLI (or `CLOUD_ACP_CODEX_MODELS`), optional `--env` |
| Stream tool calls & replies | `<1s` via hook relay, `~0.6s` via cloud RPC, with `--teleport` fallback | Streaming JSON events (`reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `agent_message`) |
| Native Allow/Deny approval cards | Yes via `PermissionRequest` hook -> ACP `session/request_permission` (plus `requires_action` alerts without hooks) | CLI exits on approval required |
| Images in your prompt | PNG, JPEG, GIF or WebP, [encrypted on a hidden ref](#images-in-a-prompt) of the checkout's `origin` | N/A |
| Inline screenshots & images | Decoded from `tool_result` blocks to `~/.cloud-acp/claude/media/` | N/A |
| Attach to existing session | Yes (`attach <url>` / `watch <url>`) | Yes (`attach <thread_id>` / `resume <thread_id>`) |
| Follow-up messages | Yes (`claude -p --cloud <id>`) + live/polled reply. A model or effort picked mid-session is sent first as `/model` or `/effort` | Yes (`codex exec --cloud resume`) |
| `session/list` and `session/load` | Yes (merges active cloud sessions + catches up after sleep) | Yes (replays locally persisted multi-turn transcripts) |
| Auto-list web/mobile sessions without URLs | Yes (`list --cloud`, `sync --discover`, and ACP `session/list` via `claude` control RPC) | Not exposed by CLI |

## Fast cloud RPC with `--teleport` fallback

By default, `cloud-acp` talks to your signed-in `claude` binary over `claude -p --input-format stream-json --output-format stream-json --verbose` using its built-in control requests (`list_cloud_sessions`, `get_cloud_session`, `get_cloud_session_transcript`). Credentials never leave `claude`, no model tokens are spent, and no temporary git clone is needed (~0.5s to list sessions, ~0.6s to fetch a transcript).

To avoid spawning a new `claude` process on every poll across multiple watched threads, `cloud-acp` keeps a persistent `claude` control-RPC process alive:

- When the local relay daemon (`cloud-acp relay`) is running, watching ACP processes proxy cloud RPC calls through loopback `POST /internal/cloud-rpc`, sharing **one** persistent `claude` process (with in-flight request coalescing and idle shutdown) across all threads.
- When the relay is unavailable or disabled, each watch loop reuses a single process-local persistent `claude` RPC child and closes it when the turn ends.
- Watch polling uses jittered adaptive intervals during quiet stretches, skips redundant transcript/session disk rewrites when nothing changed, and backs off across transient mid-watch errors instead of failing after 3 polls. An established watch gives up only after 30 minutes without one successful read.

Because those control requests are internal to Claude Code, `cloud-acp` decodes every response strictly and falls back to a disposable `git clone --shared` + `--teleport` only when the control RPC is genuinely unsupported (`CloudControlUnsupportedError`) or when `CLOUD_ACP_DISABLE_CLOUD_RPC=1` — never on transient RPC timeouts:

```sh
claude -p --teleport <session_id> --settings '{"disableAllHooks":true}' --output-format json '/cost'
```

inside a disposable `git clone --shared` directory. Running `/cost` downloads the session transcript without spending model tokens or modifying your local checkout. Both the temporary clone and the temporary `~/.claude/projects/.../<uuid>.jsonl` file are deleted immediately after reading (and on `SIGINT`/`SIGTERM`).

Delta tracking uses per-event keys (`syncedEventKeys`) rather than array lengths so sessions that compact mid-run continue streaming cleanly.

## Launching and unattended sessions

A client such as T3 Code starts cloud sessions on behalf of a parent agent, so nobody is looking at the session's own page.

- **Launch:** the `claude` CLI gives the create call 15 seconds. When that call, or a git step before it, times out, `cloud-acp` retries for up to `CLOUD_ACP_LAUNCH_MINUTES`. With `CLOUD_ACP_AUTO_BRANCH=1` it first looks for a session that already carries the launch branch name, so a create call that succeeded late is adopted and not repeated.
- **No GitHub checkout:** a launch from a folder that is not in a GitHub checkout fails at once and lists the checkouts inside it. Such a session would have no code and would stop to ask for a repository.
- **Workspace trust:** Claude Code starts a cloud session only from a folder you trust, and nobody can answer its terminal prompt here. `cloud-acp` stops the launch and shows an approval card that names the folder (the main checkout when you work in a worktree). If you choose **Trust this folder**, it sets `hasTrustDialogAccepted` for that folder in Claude Code's own `.claude.json` (in `CLAUDE_CONFIG_DIR` or your home folder) and retries the launch once. If you cancel, or the client has no approval cards, nothing is saved and the launch fails at once. You can then run `claude` in that folder, accept the prompt and retry.
- **Fewer requests:** sessions start with `--permission-mode auto`, and the brief ends with a note that nobody can answer the question tool, a plan or an approval prompt there.
- **Questions and plans:** the note tells the session to end its turn with a fenced `question` block, JSON in the shape of Claude Code's question tool. `cloud-acp` opens it as an ACP form (`elicitation/create`), which T3 Code shows as a question card that the user or the parent agent can answer. The answer goes to the session as its next message, and the same turn keeps following it. A dismissed form, or a client without form support, ends the turn with the question as text, and an ordinary reply answers it.
- **Enforcing it:** with the hook from `cloud-acp install-hooks` committed, a session that still opens the question tool or plan mode is told to use the block instead. This part needs no relay, URL or secret. It applies only to sessions whose brief carries the note, so sessions a person starts keep their own prompts.
- **Held requests:** Claude Cloud accepts the answer to a permission request only through a `PermissionRequest` hook or on its own page. A follow-up message waits behind the request. If a session is still held on the second poll and no approval card is open, the turn ends with what it asked for and a link, which wakes the parent agent.

Sessions attached with `watch <url>` whose brief lacks the note stay watched while held, because a person opened them.

## Images in a prompt

`claude --cloud` takes text only, so `cloud-acp` encrypts attached images (AES-256, a new key for each image) and pushes them to `refs/cloud-acp/images/<id>` on the checkout's `origin`. The message tells the session how to fetch the exact commit, decrypt the images and open them.

- **Limits:** up to 10 images, 10 MB each and 20 MB together. Commands such as `/watch`, `attach <url>` or `/model` take no images.
- **Push access:** you need push access to `origin`, and `origin` must be the repository the session works on. Otherwise the prompt fails before anything is pushed or sent.
- **Cleanup:** the ref is removed when the turn settles, or when the message could not be delivered. If the turn ends earlier (you stop it, the session is held on a request, the watch time runs out, or `CLOUD_ACP_WAIT_REPLY=0`), the ref stays so the session can still read the images, and `cloud-acp` prints the `git push origin --delete <ref>` command for it. If `cloud-acp` is killed, find leftover refs with `git ls-remote origin 'refs/cloud-acp/*'`.
- **Privacy:** anyone who can read the repository can fetch the encrypted data while the ref exists. GitHub can keep unreferenced objects, reachable by commit ID, until it collects garbage. The keys are in the message, so they stay in the session transcript and its local copies: anyone with both the transcript and the encrypted data can open the images. Do not attach an image that must not leave your machine.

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
