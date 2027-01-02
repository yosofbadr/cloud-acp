# Cloud providers

`cloud-acp` exposes each cloud coding agent behind a shared `CloudProvider` interface (`src/providers/`). Every provider uses official vendor CLIs or documented REST APIs — never browser cookies or private auth scraping.

## Capability matrix

| Provider | Launch & follow-up | Live tools / thoughts | Native ACP approvals | Remote list (`list --cloud`) | Auth |
| --- | --- | --- | --- | --- | --- |
| **Claude Cloud** (`claude`) | Yes (`--cloud` PTY + `-p --cloud`) | `<1s` hook relay, `~0.6s` RPC, `--teleport` fallback | Yes (`PermissionRequest` hook + form elicitation) | Yes (`list_cloud_sessions` RPC) | `claude auth login` |
| **Codex Cloud** (`codex`) | Yes (`codex exec --cloud --json` + `resume`) | Streaming `reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search` | No (CLI exits if blocked) | Local registry only (CLI has no non-interactive list) | `codex login` |
| **Cursor Cloud** (`cursor`) | Yes (`api.cursor.com` v0 & v1) | Incremental conversation polling + PR/branch summary | No | Yes (`GET /v0/agents` or `/v1/agents`) | `CURSOR_AGENTS_API_KEY` or `CURSOR_API_KEY` |
| **Google Jules** (`jules`) | Yes (`v1alpha` REST API + `@google/jules` CLI fallback) | Plans, progress, `bashOutput` tool calls, agent messages | Yes (`AWAITING_PLAN_APPROVAL` -> `approvePlan`) | Yes (`GET /v1alpha/sessions` or `jules remote list`) | `JULES_API_KEY` or `jules login` |
| **GitHub Copilot Cloud** (`copilot`) | Yes (`gh agent-task create` + `gh pr comment @copilot`) | Incremental `gh agent-task view --log` streaming | No | Yes (`gh agent-task list --json`) | `gh auth login` + Copilot Pro/Business/Enterprise |
| **Devin Cloud** (`devin`) | Yes (`api.devin.ai/v1/sessions` + `/message`) | Incremental message polling, `blocked` handoff, PR links | No | Yes (`GET /v1/sessions`) | `DEVIN_API_KEY` |

## Per-provider setup

### Claude Cloud (`claude`)

Requires the official Claude Code CLI signed in via `claude auth login` with GitHub connected.

```sh
cloud-acp setup --install
cloud-acp doctor
```

For live tool streaming and Allow/Deny approval cards, set `CLOUD_ACP_HOOK_URL` and `CLOUD_ACP_HOOK_SECRET` in your environment at `https://claude.ai/code` and run `cloud-acp init-hooks` inside each repository.

### Codex Cloud (`codex`)

Requires the official OpenAI Codex CLI (`codex login`) with `codex exec --cloud` support.

```sh
cloud-acp setup --install --codex
```

The model picker shows the models your local Codex CLI reports (`model/list` on `codex app-server`), each with its own effort levels. New models appear without a `cloud-acp` update. A CLI that is not signed in still reports its built-in list, so a listed model is not proof that your account can use it. If the CLI cannot list its models, the picker keeps the last list it received, or shows only `default` if there is none. Codex Cloud fixes the model when a session starts; the effort can change with each message.

Optional environment variables:
- `CLOUD_ACP_CODEX_MODEL`: model preselected for new sessions (`default` keeps your Codex Cloud account default).
- `CLOUD_ACP_CODEX_MODELS` (`id=Label,...`): replaces the models in the picker with your own list.
- `CLOUD_ACP_CODEX_EFFORT`: default reasoning effort, one of the levels the picker shows for the model. A level the model does not support is ignored.
- `CLOUD_ACP_CODEX_ENV` / `CLOUD_ACP_CODEX_ENVS`: saved Codex Cloud environment IDs passed via `--env`.
- `CLOUD_ACP_CODEX_BIN`: custom `codex` binary path.

In-thread commands: `attach <thread_id>` or `resume <thread_id>`.

### Cursor Cloud Agents (`cursor`)

Uses Cursor's official Cloud Agents REST API (`https://api.cursor.com`) authenticated with HTTP Basic auth using your API key from the Cursor dashboard.

```sh
export CURSOR_AGENTS_API_KEY="crsr_..."   # or CURSOR_API_KEY
cloud-acp setup --install --cursor
```

Optional environment variables:
- `CLOUD_ACP_CURSOR_API_VERSION`: `v0` (default GA API: `/v0/agents`, `/conversation`, `/followup`, `/stop`) or `v1` (public beta runs API: `/v1/agents`, `/runs`, `/cancel`).
- `CLOUD_ACP_CURSOR_MODEL` / `CLOUD_ACP_CURSOR_MODELS`: default or custom models (`composer-2`, `claude-4.5-sonnet-thinking`, `gpt-5.4`).
- `CLOUD_ACP_CURSOR_AUTO_PR`: `1` (default) or `0` to control automatic pull request creation.
- `CLOUD_ACP_CURSOR_API_URL`: override API base URL for proxies or tests.

In-thread commands: `watch <agent_id|url>`, `attach <agent_id|url>`, `/sync`, `/watch [minutes]`, `/stop`.

### Google Jules (`jules`)

Works with either the official Jules REST API (`https://jules.googleapis.com/v1alpha` via `X-Goog-Api-Key`) or the official `@google/jules` CLI (`jules remote new`, `jules remote list`, `jules remote pull`).

**Recommended (REST API — full streaming, follow-ups, and ACP plan approvals):**

```sh
export JULES_API_KEY="..."   # create at https://jules.google.com/settings
cloud-acp setup --install --jules
```

**CLI fallback (`@google/jules`):**

```sh
npm install -g @google/jules
jules login
cloud-acp setup --install --jules
```

Optional environment variables:
- `CLOUD_ACP_JULES_AUTOMATION_MODE`: `AUTO_CREATE_PR` (default) or `MANUAL` (`AUTOMATION_MODE_UNSPECIFIED`).
- `CLOUD_ACP_JULES_REQUIRE_PLAN_APPROVAL`: set to `1` to pause for an ACP Allow/Deny approval card before edits.
- `CLOUD_ACP_JULES_BIN` / `CLOUD_ACP_JULES_API_URL`: override CLI binary or API base URL.

In-thread commands: `watch <session_id|url>`, `/sync`, `/watch [minutes]`, `/approve` (approve pending plan), `/pull [--apply]` (pull patch via `@google/jules` CLI).

### GitHub Copilot Cloud (`copilot`)

Uses the official GitHub CLI `gh agent-task` commands (`create`, `list`, `view --json`, `view --log`) and posts follow-up instructions to the linked draft pull request via `gh pr comment <pr> --body "@copilot ..."`.

> **Account requirement:** Copilot coding agent tasks require **GitHub Copilot Pro, Pro+, Business, or Enterprise** with coding agent enabled on the repository. GitHub Copilot Free accounts cannot launch cloud agent tasks; `cloud-acp` detects entitlement errors and reports this clearly. Because many developers keep `gh` signed in without a paid Copilot plan, `setup --install` only registers Copilot Cloud when you pass `--copilot` (or `--providers ...,copilot`).

```sh
gh auth login
cloud-acp setup --install --copilot
```

Optional environment variables:
- `CLOUD_ACP_COPILOT_BASE_BRANCH`: `default` (repo default branch), `current` (local checked-out branch), or a specific branch name.
- `CLOUD_ACP_COPILOT_AGENT` / `CLOUD_ACP_COPILOT_AGENTS`: custom agents from `.github/agents/<name>.md` passed via `--custom-agent`.
- `CLOUD_ACP_GH_BIN`: override `gh` binary path.

In-thread commands: `watch <session_id|pr_url>`, `/sync`, `/logs`, `/watch [minutes]`.

### Devin Cloud (`devin`)

Uses Cognition's official Devin REST API (`https://api.devin.ai/v1`) with Bearer authentication.

```sh
export DEVIN_API_KEY="apk_..."
cloud-acp setup --install --devin
```

Optional environment variables:
- `CLOUD_ACP_DEVIN_MAX_ACU`: default ACU cap (`5`, `10`, `25`, `50`).
- `CLOUD_ACP_DEVIN_PLAYBOOK` / `CLOUD_ACP_DEVIN_PLAYBOOKS`: optional playbook IDs (`id=Label,...`).
- `CLOUD_ACP_DEVIN_API_URL`: override API base URL.

In-thread commands: `watch <session_id|url>`, `/sync`, `/watch [minutes]`. When Devin enters `blocked` state, replying in the thread sends `POST /v1/sessions/{id}/message` and resumes the session automatically.

## Investigated surfaces not implemented as cloud adapters

We audited additional local/cloud surfaces and intentionally left them out of `cloud-acp` rather than faking cloud execution or scraping unofficial auth:

- **Grok Build (`grok` CLI, tested `1.0.116`):**
  - Already ships a native ACP stdio server (`grok agent stdio`) for local execution — point T3 Code or Zed directly at `grok agent stdio` without a wrapper.
  - Does **not** expose an xAI-hosted cloud coding session mode. `grok worker` registers your local machine as a Cursor private worker, and `grok agent headless` hosts a local agent over a WebSocket relay rather than launching a remote cloud VM.
- **Google Colab (`googlecolab/google-colab-cli` & `colaboratory.googleapis.com`):**
  - Official `colab` CLI provisions remote CPU/GPU/TPU Jupyter runtimes (`colab new`, `colab exec`, `colab run`, `colab ssh`), and Colab Enterprise provides runtime provisioning APIs.
  - Colab is a **remote Python/GPU compute kernel**, not an autonomous LLM coding agent with prompts, plans, or git PR workflows. It fits better as a tool/skill called *by* a coding agent than as an ACP conversational provider.
- **OpenCode (`opencode.ai`):**
  - Open-source agent with its own HTTP/OpenAPI server that you self-host on a local machine or your own VPS rather than a managed vendor cloud sandbox, and it speaks ACP natively.
- **Factory Droid (`api.factory.ai`) and Sourcegraph Amp (`@ampcode/cli`):**
  - Both have commercial SaaS / SDK surfaces, but currently lack a stable, publicly documented unauthenticated/standard cloud-session REST schema comparable to Cursor, Jules, Copilot, or Devin; can be added cleanly as `src/providers/*.ts` modules once their cloud session APIs stabilize.
