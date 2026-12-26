---
name: claude-cloud
description: Delegate coding work, long test suites, or investigations to Claude Code Cloud (claude.ai/code) through Cloud ACP in T3 Code so sessions run on Anthropic's VM with live streaming, native approval cards, and automatic parent wakeup.
---

Use **Claude Cloud** (`cloud-acp`) whenever a self-contained task in a GitHub repository can run on Anthropic's cloud VM instead of tying up this machine.

## 1. Push required commits first

Cloud sessions clone from GitHub, so any commit the task depends on must be pushed first. Ask before pushing to `main` or `master`.

## 2. Delegate through T3 Code's `Claude Cloud` provider

1. Call `orchestrator_capabilities` once to confirm the `Claude Cloud` provider ID (typically `acpRegistry_claude_cloud`) and its advertised Anthropic models (`opus`, `sonnet`, `haiku`) and reasoning effort levels (`thought_level`: `low`, `medium`, `high`, `xhigh`, `max`).
2. Launch independent tasks in parallel with `delegate_task`:
   - `target`: `{ providerInstanceId: "acpRegistry_claude_cloud", model: "opus", options: { thought_level: "high" } }` (use `sonnet` with `low`/`medium` for lightweight command runs).
   - `mode`: `"async"`.
   - `task`: a self-contained brief with the goal, key files, checks to run, and what to commit and push. Keep secrets and personal paths out.
3. While the cloud session runs:
   - `cloud-acp` creates an isolated `claude/acp-*` branch from `origin`.
   - Tool calls, thinking, and screenshots stream directly into the nested child thread.
   - Any permission request on the cloud VM surfaces as a native Allow/Deny card in T3 Code when hooks are enabled.
   - When the cloud session finishes, T3 Code wakes this parent thread automatically with the child's final summary.

## 3. Follow up or bring the branch back

- To ask the cloud session for revisions, send a message to the child thread with `t3_thread_send`.
- To inspect and land its branch locally, fetch the branch printed in the child thread (`git fetch origin <branch>`), review `git diff origin/<base>...origin/<branch>`, run any local-only checks, merge/land by the repo's rules, and delete the temporary remote branch.

## 4. Watching existing or CI cloud sessions

- Paste any `https://claude.ai/code/session_...` URL (`watch <url>`) as the first prompt of a **Claude Cloud** thread, or run `cloud-acp open <url>` from the terminal.
- To watch CI-triggered sessions on GitHub Actions, run `cloud-acp watch-github <owner/repo> --workflow <file> --failures-only`.
