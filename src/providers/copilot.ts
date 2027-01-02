import type { AuthMethod, ClientCapabilities, SessionConfigOption } from "@agentclientprotocol/sdk";
import {
  emitTranscriptEvents,
  parseRepoSlug,
  readGitOriginSlug,
  type ClaudeTranscript,
  type TranscriptEvent,
} from "../claude-transcript.js";
import type { SessionRecord } from "../sessions.js";
import type {
  CloudProvider,
  ListRemoteSessionsOptions,
  NamedOption,
  ProviderStatus,
  ProviderTurn,
  RemoteSessionSummary,
  SessionLoaderContext,
} from "./types.js";
import {
  checkLocalGitCloudNotice,
  execCommand,
  parseNamedEnvOptions,
  pollIntervalMsFromEnv,
  probeBinaryVersion,
  resolveRepoAndBranch,
  runInteractiveLogin,
  sleep,
  supportsTerminalAuth,
  watchMinutesFromEnv,
} from "./utils.js";

export const COPILOT_ACCENT_COLOR = "#6e40c9";

const AGENT_TASK_JSON_FIELDS =
  "completedAt,createdAt,id,name,pullRequestNumber,pullRequestState,pullRequestTitle,pullRequestUrl,repository,state,updatedAt,user";

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "canceled", "timed_out", "error"]);

interface GhAgentTaskRecord {
  id?: string;
  name?: string;
  state?: string;
  repository?: string;
  pullRequestNumber?: number;
  pullRequestState?: string;
  pullRequestTitle?: string;
  pullRequestUrl?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
  user?: string | { login?: string };
}

function ghBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLOUD_ACP_GH_BIN || "gh";
}

export function copilotAgentOptions(env: NodeJS.ProcessEnv = process.env): NamedOption[] {
  return parseNamedEnvOptions(
    env.CLOUD_ACP_COPILOT_AGENTS,
    env.CLOUD_ACP_COPILOT_AGENT,
    "Custom Copilot agent defined in .github/agents/<name>.md",
  );
}

export function buildCopilotSessionConfig(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  const defaultBase = env.CLOUD_ACP_COPILOT_BASE_BRANCH?.trim() || "default";
  const currentBase = session?.providerOptions?.baseBranch || defaultBase;
  const options: SessionConfigOption[] = [
    {
      id: "base_branch",
      name: "Base branch",
      description: "Target base branch for the Copilot pull request (--base)",
      type: "select",
      currentValue: currentBase,
      options: [
        { value: "default", name: "Repository default", description: "Use the repository's default branch" },
        { value: "current", name: "Current local branch", description: "Use the currently checked-out branch" },
      ],
    },
  ];

  const customAgents = copilotAgentOptions(env);
  if (customAgents.length > 0) {
    const defaultAgent = env.CLOUD_ACP_COPILOT_AGENT?.trim() || "default";
    const currentAgent = session?.providerOptions?.customAgent || defaultAgent;
    options.push({
      id: "custom_agent",
      name: "Custom agent",
      description: "Custom agent profile passed via --custom-agent",
      type: "select",
      currentValue: currentAgent,
      options: [
        { value: "default", name: "Default Copilot agent", description: "Standard GitHub Copilot coding agent" },
        ...customAgents.map((a) => ({ value: a.id, name: a.name, description: a.description })),
      ],
    });
  }

  return { configOptions: options };
}

export function applyCopilotConfigOption(
  session: Partial<SessionRecord>,
  configId: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  if (configId === "base_branch") {
    if (typeof value !== "string" || !value.trim()) throw new Error("Expected a non-empty base_branch value");
    session.providerOptions = { ...(session.providerOptions ?? {}), baseBranch: value.trim() };
    return buildCopilotSessionConfig(session, env);
  }
  if (configId === "custom_agent") {
    if (typeof value !== "string" || !value.trim()) throw new Error("Expected a non-empty custom_agent value");
    const clean = value.trim();
    const next = { ...(session.providerOptions ?? {}) };
    if (clean === "default") delete next.customAgent;
    else next.customAgent = clean;
    session.providerOptions = next;
    return buildCopilotSessionConfig(session, env);
  }
  throw new Error(`Unknown GitHub Copilot Cloud config option: ${configId}`);
}

const copilotAttachPattern =
  /^(?:\/?(attach|watch)\s+)?(?:https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:\/agent-sessions\/([0-9a-f-]{8,64}))?|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))\S*$/i;
const syncCommandPattern = /^\/?(?:sync|refresh|logs?)$/i;
const watchCommandPattern = /^\/?watch(?:\s+(\d+(?:\.\d+)?))?$/i;

function formatCopilotError(raw: string): Error {
  const lower = raw.toLowerCase();
  if (
    lower.includes("copilot") &&
    (lower.includes("subscription") ||
      lower.includes("entitlement") ||
      lower.includes("not enabled") ||
      lower.includes("forbidden") ||
      lower.includes("403"))
  ) {
    return new Error(
      `GitHub Copilot coding agent is not enabled for this account or repository (${raw.trim()}). ` +
      "Copilot coding agent requires Copilot Pro, Pro+, Business, or Enterprise (Copilot Free does not include cloud agent tasks).",
    );
  }
  return new Error(`GitHub Copilot Cloud: ${raw.trim()}`);
}

function parseTaskRecord(stdout: string): GhAgentTaskRecord | null {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (Array.isArray(parsed)) {
      return (parsed[0] as GhAgentTaskRecord | undefined) ?? null;
    }
    if (parsed && typeof parsed === "object") {
      return parsed as GhAgentTaskRecord;
    }
  } catch {
    return null;
  }
  return null;
}

function taskLink(task: GhAgentTaskRecord, fallbackId: string): string {
  if (task.pullRequestUrl && task.id) {
    return `${task.pullRequestUrl}/agent-sessions/${task.id}`;
  }
  return task.pullRequestUrl || `copilot-task:${fallbackId}`;
}

async function viewCopilotTask(
  taskRef: string,
  repo: string | null | undefined,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<GhAgentTaskRecord | null> {
  const args = ["agent-task", "view", taskRef, "--json", AGENT_TASK_JSON_FIELDS];
  if (repo) args.push("--repo", repo);
  const res = await execCommand(ghBin(env), args, {
    env,
    signal,
    notFoundHint: "Could not find 'gh' on PATH. Install the GitHub CLI (v2.80+) and run `gh auth login`.",
  });
  if (res.code !== 0) {
    throw formatCopilotError(res.stderr || res.stdout || `exit code ${res.code}`);
  }
  return parseTaskRecord(res.stdout);
}

async function fetchCopilotTaskLog(
  taskRef: string,
  repo: string | null | undefined,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  const args = ["agent-task", "view", taskRef, "--log"];
  if (repo) args.push("--repo", repo);
  const res = await execCommand(ghBin(env), args, { env, signal });
  if (res.code !== 0) return "";
  return res.stdout.trim();
}

async function watchCopilotTask(
  turn: ProviderTurn,
  env: NodeJS.ProcessEnv,
  { maxMinutes = watchMinutesFromEnv(env), initialLog = "" }: { maxMinutes?: number; initialLog?: string } = {},
): Promise<void> {
  const remoteId = turn.remoteId!;
  const pollMs = pollIntervalMsFromEnv(env, 8_000);
  const deadline = Date.now() + Math.max(maxMinutes, 0.05) * 60_000;
  let lastLog = initialLog;
  let lastState = "";

  while (true) {
    turn.signal.throwIfAborted();
    const task = await viewCopilotTask(remoteId, turn.session.repo, env, turn.signal);
    const state = (task?.state || "unknown").toLowerCase();
    const log = await fetchCopilotTaskLog(remoteId, turn.session.repo, env, turn.signal).catch(() => "");

    if (log && log.length > lastLog.length && log.startsWith(lastLog)) {
      const delta = log.slice(lastLog.length).trim();
      if (delta) await turn.emit(`${delta}\n`);
      lastLog = log;
    } else if (log && log !== lastLog) {
      await turn.emit(`${log}\n`);
      lastLog = log;
    } else if (state !== lastState && state !== "unknown") {
      await turn.emit(`*Copilot agent status: \`${state}\`*\n`);
    }
    lastState = state;

    if (task) {
      const events: TranscriptEvent[] = [];
      if (turn.prompt) {
        events.push({ key: `copilot:${remoteId}:prompt`, kind: "user", timestamp: task.createdAt || null, text: turn.prompt });
      }
      if (lastLog) {
        events.push({ key: `copilot:${remoteId}:log`, kind: "assistant", timestamp: task.updatedAt || null, text: lastLog, model: "copilot" });
      }
      const transcript: ClaudeTranscript = {
        remoteId,
        repo: parseRepoSlug(task.repository) || turn.session.repo || null,
        title: task.pullRequestTitle || task.name || null,
        branch: null,
        model: "copilot",
        vmSessionId: null,
        lastTimestamp: task.updatedAt || new Date().toISOString(),
        turnComplete: TERMINAL_STATES.has(state),
        hasStopMarker: TERMINAL_STATES.has(state),
        status: state,
        events,
        fetchedAt: new Date().toISOString(),
      };
      await turn.saveTranscript?.(remoteId, transcript);
      await turn.updateSession?.({
        repo: transcript.repo ?? turn.session.repo,
        title: turn.session.title || transcript.title,
        status: state,
        url: taskLink(task, remoteId),
        prUrl: task.pullRequestUrl ?? turn.session.prUrl,
        prNumber: task.pullRequestNumber ?? turn.session.prNumber,
        lastSyncedAt: transcript.fetchedAt,
      });
    }

    if (TERMINAL_STATES.has(state)) {
      const parts: string[] = [];
      if (task?.pullRequestUrl) parts.push(`PR: ${task.pullRequestUrl}`);
      parts.push(`Status: \`${state}\``);
      await turn.emit(`\n---\nGitHub Copilot Cloud finished · ${parts.join(" · ")}\n`);
      return;
    }

    if (Date.now() >= deadline) {
      const url = task ? taskLink(task, remoteId) : remoteId;
      await turn.emit(`\nStill running in GitHub Copilot Cloud — send \`/watch\` to keep following. ${url}\n`);
      return;
    }

    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 25)), turn.signal);
  }
}

export async function runCopilotTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const trimmed = turn.prompt.trim();

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(copilotAttachPattern);
    if (attachMatch) {
      const repoFromUrl = attachMatch[2] ? parseRepoSlug(attachMatch[2]) : null;
      const prNum = attachMatch[3] ? Number(attachMatch[3]) : null;
      const sessionId = attachMatch[4] || attachMatch[5] || null;
      const lookupRef = sessionId || (prNum ? String(prNum) : "");
      const task = await viewCopilotTask(lookupRef, repoFromUrl || turn.session.repo, env, turn.signal);
      const remoteId = task?.id || sessionId || (prNum ? `pr-${prNum}` : "");
      if (!remoteId) throw new Error("Could not resolve GitHub Copilot agent task ID.");
      await turn.remember(remoteId);
      turn.remoteId = remoteId;
      await turn.updateSession?.({
        repo: parseRepoSlug(task?.repository) || repoFromUrl || turn.session.repo,
        prUrl: task?.pullRequestUrl ?? turn.session.prUrl,
        prNumber: task?.pullRequestNumber ?? prNum ?? turn.session.prNumber,
        url: task ? taskLink(task, remoteId) : undefined,
      });
      await turn.emit(`Watching GitHub Copilot Cloud task: ${task ? taskLink(task, remoteId) : remoteId}\n\n`);
      await watchCopilotTask(turn, env);
      return;
    }
  }

  if (turn.remoteId) {
    if (syncCommandPattern.test(trimmed)) {
      const task = await viewCopilotTask(turn.remoteId, turn.session.repo, env, turn.signal);
      const log = await fetchCopilotTaskLog(turn.remoteId, turn.session.repo, env, turn.signal).catch(() => "");
      const summary = [
        `Status: \`${task?.state || "unknown"}\``,
        task?.pullRequestUrl ? `PR: ${task.pullRequestUrl}` : null,
      ].filter(Boolean).join(" · ");
      await turn.emit(log ? `${summary}\n\n${log}` : summary);
      return;
    }

    const watchMatch = trimmed.match(watchCommandPattern);
    if (watchMatch) {
      const minutes = watchMatch[1] ? Number(watchMatch[1]) : watchMinutesFromEnv(env);
      await watchCopilotTask(turn, env, { maxMinutes: minutes });
      return;
    }

    let prNumber = turn.session.prNumber;
    let repo = turn.session.repo;
    if (!prNumber) {
      const task = await viewCopilotTask(turn.remoteId, repo, env, turn.signal).catch(() => null);
      prNumber = task?.pullRequestNumber ?? null;
      repo = parseRepoSlug(task?.repository) || repo;
    }
    if (!prNumber) {
      throw new Error(
        `Cannot send follow-up: no pull request is linked to Copilot task \`${turn.remoteId}\` yet. Send \`/watch\` to wait for the draft PR.`,
      );
    }

    const body = trimmed.startsWith("@copilot") ? turn.prompt : `@copilot ${turn.prompt}`;
    const args = ["pr", "comment", String(prNumber), "--body", body];
    if (repo) args.push("--repo", repo);
    const res = await execCommand(ghBin(env), args, {
      cwd: turn.cwd,
      env,
      signal: turn.signal,
      notFoundHint: "Could not find 'gh' on PATH.",
    });
    if (res.code !== 0) {
      throw formatCopilotError(res.stderr || res.stdout || `exit code ${res.code}`);
    }
    await turn.emit(
      `Posted follow-up comment to @copilot on PR #${prNumber}` +
      `${turn.session.prUrl ? ` (${turn.session.prUrl})` : ""}. Send \`/watch\` to monitor progress.`,
    );
    return;
  }

  const { repo, branch } = await resolveRepoAndBranch(turn.cwd);
  if (!repo && env.CLOUD_ACP_ALLOW_NO_REPO !== "1") {
    throw new Error(
      `No GitHub Copilot agent task was started: ${turn.cwd} is not a GitHub checkout with an origin remote.`,
    );
  }

  const gitNotice = await checkLocalGitCloudNotice(turn.cwd, "GitHub Copilot Cloud");
  if (gitNotice) await turn.emit(gitNotice + "\n\n");

  const args = ["agent-task", "create", "-F", "-"];
  if (repo) args.push("-R", repo);
  const basePref = turn.session.providerOptions?.baseBranch || env.CLOUD_ACP_COPILOT_BASE_BRANCH || "default";
  if (basePref === "current" && branch) {
    args.push("-b", branch);
  } else if (basePref !== "default" && basePref !== "current") {
    args.push("-b", basePref);
  }
  const customAgent = turn.session.providerOptions?.customAgent || env.CLOUD_ACP_COPILOT_AGENT || "";
  if (customAgent && customAgent !== "default") {
    args.push("-a", customAgent);
  }

  const created = await execCommand(ghBin(env), args, {
    cwd: turn.cwd,
    env,
    input: turn.prompt,
    signal: turn.signal,
    timeout: 120_000,
    notFoundHint: "Could not find 'gh' on PATH. Install GitHub CLI (v2.80+) and run `gh auth login`.",
  });
  if (created.code !== 0) {
    throw formatCopilotError(created.stderr || created.stdout || `exit code ${created.code}`);
  }

  const output = `${created.stdout}\n${created.stderr}`.trim();
  const prUrlMatch = output.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/);
  const sessionMatch =
    output.match(/agent-sessions\/([0-9a-f-]{8,64})/i) ||
    output.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);

  let task: GhAgentTaskRecord | null = null;
  let remoteId = sessionMatch?.[1] || "";
  const prUrl = prUrlMatch?.[0] || null;
  const prNumber = prUrlMatch ? Number(prUrlMatch[1]) : null;

  if (!remoteId && prNumber) {
    task = await viewCopilotTask(String(prNumber), repo, env, turn.signal).catch(() => null);
    remoteId = task?.id || `pr-${prNumber}`;
  } else if (remoteId) {
    task = await viewCopilotTask(remoteId, repo, env, turn.signal).catch(() => null);
  }
  if (!remoteId) {
    throw new Error(`GitHub Copilot Cloud did not return a task ID or pull request URL:\n${output}`);
  }

  await turn.remember(remoteId);
  turn.remoteId = remoteId;
  await turn.updateSession?.({
    repo: repo ?? parseRepoSlug(task?.repository) ?? undefined,
    title: task?.pullRequestTitle || task?.name || turn.session.title,
    status: (task?.state || "queued").toLowerCase(),
    prUrl: task?.pullRequestUrl || prUrl,
    prNumber: task?.pullRequestNumber || prNumber,
    url: task ? taskLink(task, remoteId) : (prUrl || undefined),
  });

  const link = task ? taskLink(task, remoteId) : (prUrl || remoteId);
  await turn.emit(`Started GitHub Copilot Cloud task · ${link}\n\n`);

  if (env.CLOUD_ACP_WAIT_REPLY === "0") return;
  await watchCopilotTask(turn, env);
}

export async function loadCopilotSession({ session, sessions, emitUpdate }: SessionLoaderContext): Promise<void> {
  if (!session.remoteId) return;
  const cached = await sessions.getTranscript(session.remoteId).catch(() => undefined);
  if (cached && cached.events.length > 0) {
    await emitTranscriptEvents(cached.events, emitUpdate, {
      mode: "load",
      allEvents: cached.events,
    });
    return;
  }
  await emitUpdate({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `GitHub Copilot Cloud task: ${session.url || session.prUrl || session.remoteId}`,
    },
  });
}

export async function listCopilotTasks(
  options: ListRemoteSessionsOptions = {},
): Promise<RemoteSessionSummary[]> {
  const env = options.env ?? process.env;
  const filterSlug = options.repo || (options.cwd ? await readGitOriginSlug(options.cwd).catch(() => null) : null);
  const res = await execCommand(
    ghBin(env),
    ["agent-task", "list", "--limit", "30", "--json", AGENT_TASK_JSON_FIELDS],
    {
      env,
      signal: options.signal,
      notFoundHint: "Could not find 'gh' on PATH.",
    },
  );
  if (res.code !== 0) {
    throw formatCopilotError(res.stderr || res.stdout || `exit code ${res.code}`);
  }
  const trimmed = res.stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as GhAgentTaskRecord[];
  if (!Array.isArray(parsed)) return [];

  return parsed
    .filter((item): item is GhAgentTaskRecord & { id: string } => typeof item.id === "string" && Boolean(item.id))
    .map((item) => {
      const repo = parseRepoSlug(item.repository);
      return {
        provider: "copilot" as const,
        remoteId: item.id,
        title: item.pullRequestTitle || item.name || null,
        status: (item.state || "unknown").toLowerCase(),
        repo,
        url: taskLink(item, item.id),
        prUrl: item.pullRequestUrl || null,
        updatedAt: item.updatedAt || null,
        createdAt: item.createdAt || null,
      };
    })
    .filter((item) => !filterSlug || item.repo === filterSlug);
}

function buildCopilotAuthMethods(
  clientCapabilities: ClientCapabilities | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AuthMethod[] {
  if (!supportsTerminalAuth(clientCapabilities)) return [];
  return [
    {
      id: "copilot-login",
      name: "Sign in to GitHub (gh)",
      description: "Sign in to GitHub CLI in your terminal (`gh auth login`).",
      type: "terminal",
      args: ["--login"],
      _meta: {
        "terminal-auth": {
          command: ghBin(env),
          args: ["auth", "login"],
          label: "Sign in to GitHub",
        },
      },
    },
  ];
}

export const copilotProvider: CloudProvider = {
  id: "copilot",
  title: "GitHub Copilot Cloud",
  description: "GitHub Copilot coding agent sessions via official `gh agent-task` CLI",
  accentColor: COPILOT_ACCENT_COLOR,
  run: runCopilotTurn,
  loadSession: loadCopilotSession,
  buildSessionConfig: buildCopilotSessionConfig,
  applyConfigOption: applyCopilotConfigOption,
  buildAuthMethods: buildCopilotAuthMethods,
  async runLogin(env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const bin = ghBin(env);
    return runInteractiveLogin(
      bin,
      ["auth", "login"],
      `Could not find \`${bin}\`. Install the GitHub CLI first, then run \`gh auth login\`.`,
      env,
    );
  },
  listRemoteSessions: listCopilotTasks,
  async checkStatus(env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
    const bin = ghBin(env);
    const probe = await probeBinaryVersion(bin, ["--version"], env);
    if (!probe.ok) {
      return {
        provider: "copilot",
        displayName: "GitHub Copilot Cloud",
        configured: false,
        ready: false,
        detail: `gh CLI not installed (${bin})`,
      };
    }
    const [auth, agentHelp] = await Promise.all([
      execCommand(bin, ["auth", "status"], { env, timeout: 5_000 }).catch(() => null),
      execCommand(bin, ["agent-task", "--help"], { env, timeout: 5_000 }).catch(() => null),
    ]);
    const hasAgentTask = Boolean(agentHelp && agentHelp.code === 0);
    const authed = Boolean(auth && auth.code === 0);
    const explicitlyEnabled = env.CLOUD_ACP_ENABLE_COPILOT === "1";
    if (!hasAgentTask) {
      return {
        provider: "copilot",
        displayName: "GitHub Copilot Cloud",
        configured: false,
        ready: false,
        detail: `${probe.output} — upgrade gh CLI for \`gh agent-task\` support`,
      };
    }
    if (!authed) {
      return {
        provider: "copilot",
        displayName: "GitHub Copilot Cloud",
        configured: false,
        ready: false,
        detail: `${probe.output} — not signed in (run \`gh auth login\`)`,
      };
    }
    // Many developers have `gh` signed in without a paid Copilot coding agent plan,
    // so only mark configured when explicitly opted in via CLOUD_ACP_ENABLE_COPILOT=1.
    return {
      provider: "copilot",
      displayName: "GitHub Copilot Cloud",
      configured: explicitlyEnabled,
      ready: true,
      detail: `${probe.output} with \`gh agent-task\` (requires Copilot Pro/Business/Enterprise; opt in via --copilot)`,
    };
  },
  async t3Registration({ env }) {
    const bin = ghBin(env);
    return {
      providerId: "acpRegistry_copilot_cloud",
      displayName: "GitHub Copilot Cloud",
      accentColor: COPILOT_ACCENT_COLOR,
      commandArgs: ["copilot"],
      env: [
        { name: "CLOUD_ACP_GH_BIN", value: bin, sensitive: false },
        { name: "CLOUD_ACP_ENABLE_COPILOT", value: "1", sensitive: false },
      ],
    };
  },
};
