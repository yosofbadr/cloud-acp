# Setup guide

## Requirements

- **Node.js 22+** on macOS or Linux (Windows works under WSL)
- **Claude Cloud:** [Claude Code CLI](https://code.claude.com) signed in with `claude auth login` and GitHub connected
- **Codex Cloud (optional):** Codex CLI build with `codex exec --cloud` signed in with `codex login`
- **Cursor Cloud (optional):** `CURSOR_AGENTS_API_KEY` (or `CURSOR_API_KEY`) from your Cursor dashboard
- **Google Jules (optional):** `JULES_API_KEY` from `jules.google.com/settings` or `@google/jules` CLI (`jules login`)
- **GitHub Copilot Cloud (optional):** `gh` CLI (v2.80+) signed in with `gh auth login` and a paid Copilot plan
- **Devin Cloud (optional):** `DEVIN_API_KEY` from Devin settings
- **Optional:** `t3` CLI (for `open`, `sync`, `watch-github`), `gh` CLI (for `watch-github`), and `tailscale` or `cloudflared` (for Claude Cloud live approvals and sub-second hook streaming)

See [providers guide](providers.md) for per-provider environment variables and capabilities.

## Automated setup (T3 Code)

```sh
npm install -g cloud-acp
cloud-acp setup --install
```

Pass `--codex`, `--cursor`, `--jules`, `--copilot`, `--devin`, or `--providers claude,codex,cursor` to register extra providers in T3 Code. API-key providers (`cursor`, `jules`, `devin`) are also detected automatically when their API key is set in your shell; unconfigured providers are never added to your picker.

![Claude Cloud and Codex Cloud in T3 Code's model picker with effort levels](images/model-picker.webp)

`setup --install` performs four steps:
1. Generates a `0600` Bearer secret at `~/.cloud-acp/relay-secret`.
2. Installs and starts the background local hook relay (`launchd` on macOS, `systemd --user` on Linux) on `127.0.0.1:47891`.
3. Configures Tailscale Funnel on port `10000` automatically when Funnel is available on your tailnet.
4. Registers **Claude Cloud** in `~/.t3/userdata/settings.json` with Anthropic models (`opus`, `sonnet`, `haiku`), effort levels (`low`–`max`, `ultracode`), Claude's orange accent badge (`#d97757`), `CLOUD_ACP_AUTO_BRANCH=1`, and installs the bundled `claude-cloud` skill.

### Exposing the local relay without Tailscale

If you don't use Tailscale Funnel, point any HTTPS tunnel at `http://127.0.0.1:47891`:

```sh
cloudflared tunnel --url http://127.0.0.1:47891
```

### Connecting Claude Cloud hooks

1. Run `cloud-acp relay --print-config` to print `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET`.
2. Paste those two variables into your environment at `https://claude.ai/code` -> **Environments -> Settings -> Environment variables** (make sure **Network access** allows your relay host).
3. Install the secret-free hooks in each repository and commit/push them:
   ```sh
   cloud-acp init-hooks /path/to/repo
   ```
   If `.gitignore` hides `.claude/*`, `init-hooks` automatically adds negation rules so `.claude/hooks/cloud-acp-hook.mjs` is committed.
4. Verify everything with:
   ```sh
   cloud-acp doctor
   ```

## Manual client setup

### T3 Code

Open **Settings -> Providers -> Add provider -> Show more -> Local ACP command**:
- **Executable:** `cloud-acp` (or `npx`, or absolute path to `node`)
- **Arguments:** `claude` (or `-y`, `cloud-acp`, `claude` with `npx`; use `codex` for Codex Cloud)
- **Name:** `Claude Cloud`

If T3 Code runs with a minimal `PATH`, add `CLOUD_ACP_CLAUDE_BIN` (for example `/Users/user/.local/bin/claude`) in the provider's environment variables.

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
