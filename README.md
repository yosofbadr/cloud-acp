<img src="https://raw.githubusercontent.com/yosofbadr/cloud-acp/main/docs/images/icon.svg" width="96" alt="cloud-acp logo">

# cloud-acp

Run cloud coding agents inside [T3 Code](https://t3.codes), Zed or any other [ACP](https://agentclientprotocol.com) client. Supports **Claude Cloud**, **Codex Cloud**, **Cursor Cloud**, **Google Jules**, **GitHub Copilot Cloud** and **Devin Cloud** through their official CLIs and REST APIs.

![Claude Cloud session running inside T3 Code with a decoded preview screenshot and live command approval](docs/images/hero.webp)

## Install

You need Node.js 22+ on macOS or Linux (Windows works under WSL) and at least one supported cloud provider login or API key.

**Easiest way (in T3 Code):** open a thread and paste this prompt:

```text
Set up https://github.com/yosofbadr/cloud-acp for me using its skills/setup-cloud-acp/SKILL.md.
```

**From the terminal:**

```sh
npm install -g cloud-acp
npx skills add yosofbadr/cloud-acp
cloud-acp setup --install
cloud-acp doctor
```

`setup --install` registers **Claude Cloud** plus any API-key cloud providers you already have configured (pass `--codex`, `--copilot` or `--providers claude,codex,cursor,jules` for more; unconfigured providers are never added to your picker). For Claude Cloud live approvals, paste the printed `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET` at [claude.ai/code](https://claude.ai/code) and run `cloud-acp init-hooks` in your repo.

## Supported providers

| Provider | Command | Auth / Backend |
| --- | --- | --- |
| **Claude Cloud** | `cloud-acp claude` | `claude auth login` (`claude --cloud` + control RPC + hook relay) |
| **Codex Cloud** | `cloud-acp codex` | `codex login` (`codex exec --cloud --json` with tool/thought streaming) |
| **Cursor Cloud** | `cloud-acp cursor` | `CURSOR_AGENTS_API_KEY` or `CURSOR_API_KEY` (`api.cursor.com` v0 & v1) |
| **Google Jules** | `cloud-acp jules` | `JULES_API_KEY` (`jules.googleapis.com/v1alpha`) or `@google/jules` CLI |
| **GitHub Copilot Cloud** | `cloud-acp copilot` | `gh auth login` (`gh agent-task` + `gh pr comment`; requires paid Copilot plan) |
| **Devin Cloud** | `cloud-acp devin` | `DEVIN_API_KEY` (`api.devin.ai/v1`) |

See [providers guide](docs/providers.md) for per-provider setup, capabilities, limits and investigated non-cloud surfaces (Grok Build, Google Colab, etc.).

## How to use it

- **Start a cloud session:** pick any configured cloud provider in T3 Code's model picker, choose a model or provider option, and send your task.
- **Follow or list cloud sessions:** paste a session URL (`watch <url>` / `attach <url>`) or run `cloud-acp list --provider <name|all> --cloud`.
- **Approve actions in your thread:** Claude Cloud `PermissionRequest` hooks and Google Jules plan approvals render as native Allow/Deny cards in your ACP client.
- **Open CI runs:** run `cloud-acp watch-github owner/repo --failures-only` to open failed CI Claude Cloud sessions in T3 Code. See [all commands](docs/cli.md).

## Good to know

- Everything uses official documented vendor CLIs and APIs. Nothing scrapes web cookies, extracts private credentials or bypasses auth.
- `cloud-acp setup --install` only enables providers you actually configured, keeping your model picker clean.
- Claude Cloud screenshots are decoded into `~/.cloud-acp/claude/media/` so they render inline.

## Develop

```sh
npm ci
npm run check && npm test
```

[Providers guide](docs/providers.md) · [Setup guide](docs/setup.md) · [CLI & config](docs/cli.md) · [How it works](docs/how-it-works.md) · [MIT License](LICENSE)

More tools by [Yosof Badr](https://yosofbadr.com).
