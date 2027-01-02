---
name: setup-cloud-acp
description: Set up Cloud ACP (`cloud-acp`) in T3 Code, Zed, or another ACP client so the user can launch, watch, approve, and steer cloud coding sessions (Claude Cloud, Codex Cloud, Cursor Cloud, Google Jules, GitHub Copilot Cloud, Devin Cloud). Use when the user asks to set up cloud-acp or connect cloud coding agents to T3 Code or Zed.
---

Set up **Cloud ACP** (`https://github.com/yosofbadr/cloud-acp`) end-to-end with minimal effort from the user.

## 1. Install `cloud-acp`

Check whether `cloud-acp` is installed (`command -v cloud-acp`).

- If published on npm and available: install globally (`npm install -g cloud-acp`) or run via `npx -y cloud-acp`.
- Otherwise, clone `https://github.com/yosofbadr/cloud-acp` to a local folder and run `npm ci && npm run build`.

## 2. Choose providers and run automated setup

Ask which cloud providers the user wants to enable (only configured providers are added to the picker):
- **Claude Cloud** (`claude auth login`) — enabled by default
- **Codex Cloud** (`codex login`) — pass `--codex`
- **Cursor Cloud** (`CURSOR_AGENTS_API_KEY` or `CURSOR_API_KEY`) — auto-detected when env var is set, or pass `--providers cursor`
- **Google Jules** (`JULES_API_KEY` or `@google/jules`) — auto-detected when env var is set, or pass `--providers jules`
- **GitHub Copilot Cloud** (`gh auth login`, paid Copilot plan) — pass `--copilot`
- **Devin Cloud** (`DEVIN_API_KEY`) — auto-detected when env var is set, or pass `--providers devin`

Run:

```sh
cloud-acp setup --install
```

Add `--codex`, `--copilot`, or `--providers claude,codex,cursor,jules` as needed. For Claude Cloud, this generates `~/.cloud-acp/relay-secret`, starts the local hook relay (`127.0.0.1:47891`), enables Tailscale Funnel when available, registers the chosen providers in T3 Code, and installs the `claude-cloud` workflow skill.

## 3. Claude Cloud live approvals (optional, recommended for Claude Cloud)

Run `cloud-acp relay --print-config` to get `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET`.

- Ask the user to paste those two values into **Environments -> <environment> -> Environment variables** at `https://claude.ai/code` (never bypass sign-in screens or CAPTCHAs).
- In any repo where the user wants `<1s` streaming and native Allow/Deny cards, run `cloud-acp init-hooks /path/to/repo` and ask before committing `.claude/hooks/cloud-acp-hook.mjs`.

## 4. Verify everything

Run:

```sh
cloud-acp doctor
```

Confirm all selected providers report `[ok]`, then refresh T3 Code's providers (`orchestrator_capabilities` with `refresh: true`) and confirm the configured cloud providers appear in the model picker.
