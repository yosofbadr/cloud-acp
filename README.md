# Cloud ACP

Run Codex Cloud or Claude Code in the cloud from an Agent Client Protocol client such as T3 Code. Each T3 thread maps to a provider session. The provider keeps the remote session, and this adapter keeps its ID so follow-ups survive a local restart.

## Install and connect to T3 Code

Install Node.js 22 or later. In this checkout, run `npm ci`. Sign in through the vendor CLI on the machine that runs the T3 Code server.

1. In T3 Code, open **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Use the absolute path to `node` as the executable. Use the absolute path to this checkout's `src/cli.mjs` as the first argument.
3. Add `codex` or `claude` as the second argument. Name the provider **Codex Cloud** or **Claude Cloud**. To use both, add one provider for each.
4. Choose your project and the cloud provider in a new T3 thread. The first prompt creates the cloud session. Later prompts reuse it.

Use the provider card's **List sessions** to reopen an existing adapter session for a project. The list comes from this adapter's local records. It excludes sessions started on the vendor's website or through another tool.

### Codex Cloud

Use a Codex CLI build that supports `codex exec --cloud` and sign in with `codex login` using ChatGPT. The flag was added in [OpenAI's cloud exec change](https://github.com/openai/codex/pull/65586). Codex 0.173.0 predates it.

Set `CLOUD_ACP_CODEX_BIN` in the T3 provider's environment if you installed a separate Codex binary. Set `CLOUD_ACP_CODEX_ENV` to select a saved cloud environment. With no override, the CLI can infer the cloud project from a GitHub origin. Responses appear in T3 as Codex completes each message. Codex exec stops with an error if a turn requires approval or user input.

### Claude Cloud

On macOS, install Claude Code and sign in with `claude auth login`. Set `CLOUD_ACP_CLAUDE_BIN` in the T3 provider's environment if its executable is outside the server's PATH. If Claude asks you to trust a workspace, open Claude Code in that checkout and review its trust prompt before retrying in T3.

T3 displays the cloud session link and confirms queued follow-ups. Open the link for the live transcript, approvals, and diffs. Claude can bundle and upload the local Git repository when it cannot clone through GitHub. See the [Claude Cloud CLI documentation](https://code.claude.com/docs/en/claude-code-on-the-web#send-local-repositories-without-github).

## Scope

The adapter handles text prompts and keeps a local record of each launched session under `~/.cloud-acp`. Set `CLOUD_ACP_STATE_DIR` to use a different directory. The record contains session IDs, the workspace path, and the last activity time. The vendor CLIs manage authentication.

Cloud environments and their approval rules belong to the vendor. This version has no remote terminal, file sync, or automatic branch checkout. Cancel stops the local request and sends an interrupt to Codex. A submitted Claude task can keep running on the vendor's site after cancel.

## Development

Run `npm run check` and `npm test`. The tests drive the actual ACP command with controlled CLI responses for restart and resume, cloud errors, cancellation, and Claude's terminal launch.
