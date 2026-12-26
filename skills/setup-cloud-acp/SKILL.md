---
name: setup-cloud-acp
description: Set up Cloud ACP (`cloud-acp`) in T3 Code, Zed, or another ACP client so the user can launch, watch, approve, and steer Claude Code Cloud sessions natively. Use when the user asks to set up cloud-acp or connect Claude Cloud to T3 Code.
---

Set up **Cloud ACP** (`https://github.com/yosofbadr/cloud-acp`) end-to-end with minimal effort from the user.

## 1. Install `cloud-acp`

Check whether `cloud-acp` is installed (`command -v cloud-acp`).

- If published on npm and available: install globally (`npm install -g cloud-acp`) or run via `npx -y cloud-acp`.
- Otherwise, clone `https://github.com/yosofbadr/cloud-acp` to a local folder and run `npm ci && npm run build`.

## 2. Run automated local setup

Run:

```sh
cloud-acp setup --install
```

This single command:
- Generates a `0600` secret at `~/.cloud-acp/relay-secret`.
- Installs and starts the background local hook relay service (`launchd` on macOS, `systemd --user` on Linux) on `127.0.0.1:47891`.
- Enables Tailscale Funnel on port `10000` automatically when Tailscale Funnel is available on the machine.
- Adds the **Claude Cloud** ACP provider to T3 Code (`~/.t3/userdata/settings.json`) with Anthropic models, reasoning effort options, `CLOUD_ACP_AUTO_BRANCH=1`, and local relay wiring.
- Installs the bundled `claude-cloud` workflow skill into `~/.claude/skills/claude-cloud` (without overwriting existing custom skills).

If Tailscale Funnel is not available, ask the user whether they prefer a Cloudflare Tunnel (`cloudflared tunnel --url http://127.0.0.1:47891`) or skipping live hooks (polling-only mode still works with zero tunnel).

## 3. Configure the two Claude Cloud environment variables

Run `cloud-acp relay --print-config` to get `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET`.

- If you have browser access to `https://claude.ai/code` and the user is signed in, offer to open **Environments -> <environment> -> Environment variables**, add `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET`, verify **Network access** allows the relay host (Full or Custom allowlist), and click **Save changes**.
- Never bypass a sign-in screen or CAPTCHA — if not signed in, print the two lines and ask the user to paste them into `https://claude.ai/code` -> Environment settings.

## 4. Install secret-free hooks in the user's repository

Inside any GitHub repository where the user wants `<1s` streaming and native Allow/Deny cards in T3 Code:

```sh
cloud-acp init-hooks /path/to/repo
```

This creates `.claude/hooks/cloud-acp-hook.mjs`, merges hook entries into `.claude/settings.json`, and updates `.gitignore` if `.claude/*` was ignoring the hook script. Ask before committing and pushing those files to the repo's default branch.

## 5. Verify everything

Run:

```sh
cloud-acp doctor
```

Confirm `node`, `claude-cli`, `relay-local`, `relay-https`, `t3-provider`, and `repo-hooks` all report `[ok]`. Refresh T3 Code's providers (`orchestrator_capabilities` with `refresh: true`) and confirm **Claude Cloud** appears in T3 Code's model picker with Anthropic models (`Claude Opus`, `Claude Sonnet`, `Claude Haiku`) and the reasoning effort picker (`Low`, `Medium`, `High`, `Extra High`, `Max`).
