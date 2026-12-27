<img src="https://raw.githubusercontent.com/yosofbadr/cloud-acp/main/docs/images/icon.svg" width="96" alt="cloud-acp logo">

# cloud-acp

Run Claude Code Cloud and Codex Cloud sessions inside [T3 Code](https://t3.codes), Zed or any other [ACP](https://agentclientprotocol.com) client. Start cloud tasks from the model picker, watch live progress and screenshots, answer approval cards in your thread, and let parent threads wake up automatically when a cloud session finishes.

![Claude Cloud session running inside T3 Code with a decoded preview screenshot and live command approval](docs/images/hero.webp)

## Install

You need Node.js 22+ on macOS or Linux (Windows works under WSL) and the `claude` CLI signed in with `claude auth login`.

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

That installs the CLI and agent skills, registers **Claude Cloud** in T3 Code, starts the local hook relay in the background, and sets up Tailscale Funnel if you have it. Then paste the two printed env vars (`CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET`) once into your environment at [claude.ai/code](https://claude.ai/code), and run `cloud-acp init-hooks` inside any repo you want live approvals on.

For Zed, Neovim, Codex Cloud or Cloudflare Tunnel setup, see [setup guide](docs/setup.md).

## How to use it

- **Start a cloud session:** pick **Claude Cloud** in T3 Code's model picker, choose an Anthropic model (`Opus`, `Sonnet` or `Haiku`) and effort level, and send your task.
- **Follow or discover cloud sessions:** paste any `https://claude.ai/code/session_...` URL into a thread, or run `cloud-acp list --cloud` / `cloud-acp sync --discover` to pull in active sessions started on your phone or browser.
- **Answer approvals in your thread:** with hooks installed, permission prompts from the cloud VM pop up as normal Allow/Deny cards in T3 Code instead of sitting unseen on `claude.ai/code`.
- **Open CI runs:** run `cloud-acp watch-github owner/repo --failures-only` to open failed CI cloud sessions straight in T3 Code. See [all commands](docs/cli.md).

| Same session in T3 Code | Running on `claude.ai/code` |
| --- | --- |
| ![Real Claude Cloud session opened inside T3 Code](docs/images/t3-cloud-session.webp) | ![The exact same session running on claude.ai/code](docs/images/claude-web-session.webp) |

![Claude Cloud and Codex Cloud in T3 Code's model picker with effort levels](docs/images/model-picker.webp)

## Good to know

- Everything runs through the official `claude` and `codex` CLIs using your existing login. Nothing touches private APIs or extracts credentials.
- Committed hook files (`.claude/hooks/cloud-acp-hook.mjs`) contain no secrets or URLs and do nothing locally.
- If your computer sleeps or the relay is offline, permission prompts fall back to `claude.ai/code` automatically and transcripts catch up when you return.
- Screenshots Claude reads on the cloud VM are decoded into `~/.cloud-acp/claude/media/` so they render inline instead of showing broken remote `/tmp` paths.
- Live listing and sub-second transcript sync use `claude`'s built-in `stream-json` control protocol with automatic fallback to `--teleport` if the CLI changes.

## Develop

```sh
npm ci
npm run check && npm test
```

[Setup guide](docs/setup.md) · [CLI & config](docs/cli.md) · [How it works](docs/how-it-works.md) · [MIT License](LICENSE)

More tools by [Yosof Badr](https://yosofbadr.com).
