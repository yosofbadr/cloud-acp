---
name: claude-cloud
description: Delegate coding work, long test suites, or investigations to Claude Code Cloud (claude.ai/code) through Cloud ACP in T3 Code so sessions run on Anthropic's VM with live streaming, native approval cards, and automatic parent wakeup.
---

Use **Claude Cloud** (`cloud-acp`) whenever a self-contained task in a GitHub repository can run on Anthropic's cloud VM instead of tying up this machine.

## 1. Push required commits first

Cloud sessions clone from GitHub, so any commit the task depends on must be pushed first. Ask before pushing to `main` or `master`.

## 2. Delegate through T3 Code's `Claude Cloud` provider

1. Call `orchestrator_capabilities` once to confirm the `Claude Cloud` provider ID (typically `acpRegistry_claude_cloud`) and its advertised Anthropic models (`opus`, `sonnet`, `haiku`) and reasoning effort levels (`thought_level`: `low`, `medium`, `high`, `xhigh`, `max`, `ultracode`).
2. Launch independent tasks in parallel with `delegate_task`:
   - `target`: `{ providerInstanceId: "acpRegistry_claude_cloud", model: "opus", options: { thought_level: "high" } }` (use `sonnet` with `low`/`medium` for lightweight command runs).
   - `mode`: `"async"`.
   - `task`: a self-contained brief with the goal, key files, checks to run, and what to commit and push. Keep secrets and personal paths out.
3. While the cloud session runs:
   - `cloud-acp` creates an isolated `claude/acp-*` branch from `origin`.
   - Tool calls, thinking, and screenshots stream directly into the nested child thread.
   - The session runs in auto permission mode. Its questions and plans open as a question card in the child thread and wake you. Read the card with `t3_pending_request` and answer it when the brief or the user's words settle it. Otherwise ask the user, who can also answer on the card. The session continues with the answer. If the card was dismissed, reply in the child thread. Decisions you put in the brief save that round trip.
   - With hooks enabled, a permission request still surfaces as a native Allow/Deny card in T3 Code.
   - When the cloud session finishes, T3 Code wakes this parent thread automatically with the child's final summary.

4. Launch from the project or worktree of the repository the task changes. A folder outside a GitHub checkout is refused.
5. A child that ends with **Not finished: the cloud session is held on a request** is yours to resolve in the same turn. A message can't answer the request, because it waits behind it. If the brief can settle the request, start a replacement with that answer in it. If the request needs the user's approval, give them the link and say what it asks for, then send `/watch` to the child after they answer.

## 3. Follow up or bring the branch back

- To ask the cloud session for revisions, send a message to the child thread with `t3_thread_send`.
- To inspect and land its branch locally, fetch the branch printed in the child thread (`git fetch origin <branch>`), review `git diff origin/<base>...origin/<branch>`, run any local-only checks, land with `git merge --squash` (or re-author under your own git identity if you don't want the cloud VM's `Claude <noreply@anthropic.com>` author on `main`), and delete the temporary remote branch.

## 4. Watching existing or CI cloud sessions

- Paste any `https://claude.ai/code/session_...` URL (`watch <url>`) as the first prompt of a **Claude Cloud** thread, or run `cloud-acp open <url>` from the terminal.
- To watch CI-triggered sessions on GitHub Actions, run `cloud-acp watch-github <owner/repo> --workflow <file> --failures-only`.
