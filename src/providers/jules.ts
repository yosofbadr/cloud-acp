import type { AuthMethod, ClientCapabilities, SessionConfigOption } from "@agentclientprotocol/sdk";
import {
  emitTranscriptEvents,
  readGitOriginSlug,
  type ClaudeTranscript,
  type TranscriptEvent,
} from "../claude-transcript.js";
import type { SessionRecord } from "../sessions.js";
import type {
  CloudProvider,
  ListRemoteSessionsOptions,
  ProviderStatus,
  ProviderTurn,
  RemoteSessionSummary,
  SessionLoaderContext,
} from "./types.js";
import {
  checkLocalGitCloudNotice,
  execCommand,
  httpJson,
  pollIntervalMsFromEnv,
  probeBinaryVersion,
  resolveRepoAndBranch,
  runInteractiveLogin,
  sessionNameFromPrompt,
  sleep,
  supportsTerminalAuth,
  watchMinutesFromEnv,
} from "./utils.js";

export const JULES_ACCENT_COLOR = "#4285f4";
const DEFAULT_JULES_API_URL = "https://jules.googleapis.com/v1alpha";

const TERMINAL_JULES_STATES = new Set(["COMPLETED", "FAILED"]);

interface JulesSession {
  name?: string;
  id?: string;
  title?: string;
  prompt?: string;
  state?: string;
  url?: string;
  sourceContext?: {
    source?: string;
    githubRepoContext?: { startingBranch?: string };
  };
  outputs?: Array<{
    pullRequest?: { url?: string; title?: string; description?: string };
  }>;
  createTime?: string;
  updateTime?: string;
}

interface JulesActivity {
  name?: string;
  id?: string;
  description?: string;
  createTime?: string;
  originator?: string;
  planGenerated?: {
    plan?: {
      id?: string;
      steps?: Array<{ id?: string; index?: number; title?: string; description?: string }>;
    };
  };
  planApproved?: Record<string, unknown>;
  userMessaged?: { userMessage?: string; message?: string };
  agentMessaged?: { agentMessage?: string; message?: string };
  progressUpdated?: { title?: string; description?: string };
  sessionCompleted?: Record<string, unknown>;
  sessionFailed?: { reason?: string; message?: string };
  artifacts?: Array<{
    changeSet?: {
      source?: string;
      gitPatch?: { baseCommitId?: string; suggestedCommitMessage?: string; unidiffPatch?: string };
    };
    bashOutput?: { command?: string; output?: string; exitCode?: number };
  }>;
}

function julesApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = (env.CLOUD_ACP_JULES_API_KEY || env.JULES_API_KEY || "").trim();
  return key || null;
}

function julesApiBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CLOUD_ACP_JULES_API_URL || DEFAULT_JULES_API_URL).replace(/\/+$/, "");
}

function julesBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLOUD_ACP_JULES_BIN || "jules";
}

function julesHeaders(apiKey: string): Record<string, string> {
  return { "x-goog-api-key": apiKey };
}

function normalizeJulesSessionId(raw: string): string {
  return raw.replace(/^sessions\//, "").trim();
}

function julesSessionUrl(sessionId: string, session?: JulesSession): string {
  return session?.url || `https://jules.google.com/session/${encodeURIComponent(sessionId)}`;
}

function extractJulesRepo(session: JulesSession): string | null {
  const src = session.sourceContext?.source || "";
  const match = src.match(/^sources\/github\/([^/]+\/[^/]+)$/i);
  return match ? match[1].toLowerCase() : null;
}

function extractJulesPrUrl(session: JulesSession): string | null {
  for (const output of session.outputs ?? []) {
    if (output.pullRequest?.url) return output.pullRequest.url;
  }
  return null;
}

const julesAttachPattern =
  /^(?:\/?(attach|watch)\s+)?(?:https:\/\/jules\.google\.com\/session\/)?([A-Za-z0-9_-]{4,128})\S*$/i;
const syncCommandPattern = /^\/?(?:sync|refresh)$/i;
const watchCommandPattern = /^\/?watch(?:\s+(\d+(?:\.\d+)?))?$/i;
const approveCommandPattern = /^\/?approve$/i;
const pullCommandPattern = /^\/?pull(\s+--apply)?$/i;

export function buildJulesSessionConfig(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  const defaultAuto = env.CLOUD_ACP_JULES_AUTOMATION_MODE === "MANUAL"
    ? "AUTOMATION_MODE_UNSPECIFIED"
    : "AUTO_CREATE_PR";
  const currentAuto = session?.providerOptions?.automationMode || defaultAuto;
  const defaultPlan = env.CLOUD_ACP_JULES_REQUIRE_PLAN_APPROVAL === "1" ? "require" : "auto";
  const currentPlan = session?.providerOptions?.planApproval || defaultPlan;

  return {
    configOptions: [
      {
        id: "automation_mode",
        name: "Automation",
        description: "Whether Google Jules opens a GitHub pull request automatically",
        type: "select",
        currentValue: currentAuto,
        options: [
          { value: "AUTO_CREATE_PR", name: "Auto-create PR", description: "Automatically create a pull request on completion" },
          { value: "AUTOMATION_MODE_UNSPECIFIED", name: "Patch only", description: "Generate changes without auto-creating a PR" },
        ],
      },
      {
        id: "plan_approval",
        name: "Plan approval",
        description: "Whether Jules pauses for plan approval before editing code",
        type: "select",
        currentValue: currentPlan,
        options: [
          { value: "auto", name: "Auto-execute", description: "Run plan automatically without pausing" },
          { value: "require", name: "Require approval", description: "Pause and ask for plan approval in ACP" },
        ],
      },
    ],
  };
}

export function applyJulesConfigOption(
  session: Partial<SessionRecord>,
  configId: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  if (configId === "automation_mode") {
    if (value !== "AUTO_CREATE_PR" && value !== "AUTOMATION_MODE_UNSPECIFIED") {
      throw new Error(`Unsupported Jules automation_mode: ${String(value)}`);
    }
    session.providerOptions = { ...(session.providerOptions ?? {}), automationMode: value };
    return buildJulesSessionConfig(session, env);
  }
  if (configId === "plan_approval") {
    if (value !== "auto" && value !== "require") {
      throw new Error(`Unsupported Jules plan_approval: ${String(value)}`);
    }
    session.providerOptions = { ...(session.providerOptions ?? {}), planApproval: value };
    return buildJulesSessionConfig(session, env);
  }
  throw new Error(`Unknown Google Jules config option: ${configId}`);
}

function formatPlanText(activity: JulesActivity): string {
  const steps = activity.planGenerated?.plan?.steps ?? [];
  if (steps.length === 0) return activity.description || "Jules generated an execution plan.";
  const lines = ["**Jules plan:**"];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const num = typeof step.index === "number" ? step.index + 1 : i + 1;
    const title = step.title || `Step ${num}`;
    const desc = step.description ? ` — ${step.description}` : "";
    lines.push(`${num}. ${title}${desc}`);
  }
  return lines.join("\n");
}

function convertJulesActivitiesToEvents(activities: JulesActivity[]): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  for (let i = 0; i < activities.length; i += 1) {
    const act = activities[i];
    const baseId = act.id || act.name || `act_${i}`;
    const timestamp = act.createTime || null;

    if (act.userMessaged) {
      const text = (act.userMessaged.userMessage || act.userMessaged.message || act.description || "").trim();
      if (text) events.push({ key: `jules:${baseId}:user`, kind: "user", timestamp, text });
    } else if (act.planGenerated) {
      events.push({
        key: `jules:${baseId}:plan`,
        kind: "assistant",
        timestamp,
        text: formatPlanText(act),
        model: "jules",
      });
    } else if (act.agentMessaged) {
      const text = (act.agentMessaged.agentMessage || act.agentMessaged.message || act.description || "").trim();
      if (text) {
        events.push({
          key: `jules:${baseId}:agent`,
          kind: "assistant",
          timestamp,
          text,
          model: "jules",
        });
      }
    } else if (act.progressUpdated) {
      const heading = act.progressUpdated.title || act.description || "Progress";
      const detail = act.progressUpdated.description ? `: ${act.progressUpdated.description}` : "";
      events.push({
        key: `jules:${baseId}:progress`,
        kind: "thought",
        timestamp,
        text: `${heading}${detail}`,
      });
    } else if (act.sessionFailed) {
      const reason = act.sessionFailed.reason || act.sessionFailed.message || act.description || "Session failed";
      events.push({
        key: `jules:${baseId}:failed`,
        kind: "assistant",
        timestamp,
        text: `Jules session failed: ${reason}`,
        model: "jules",
      });
    }

    if (Array.isArray(act.artifacts)) {
      for (let j = 0; j < act.artifacts.length; j += 1) {
        const artifact = act.artifacts[j];
        if (artifact.bashOutput) {
          const toolCallId = `jules_bash_${baseId}_${j}`;
          const cmd = artifact.bashOutput.command || "shell";
          events.push({
            key: `jules:${baseId}:bash:${j}:call`,
            kind: "tool_call",
            toolCallId,
            timestamp,
            name: "Bash",
            input: { command: cmd },
          });
          events.push({
            key: `jules:${baseId}:bash:${j}:result`,
            kind: "tool_result",
            toolCallId,
            timestamp,
            output: (artifact.bashOutput.output || "").slice(0, 12_000),
            isError: typeof artifact.bashOutput.exitCode === "number" && artifact.bashOutput.exitCode !== 0,
          });
        } else if (artifact.changeSet?.gitPatch?.suggestedCommitMessage) {
          events.push({
            key: `jules:${baseId}:patch:${j}`,
            kind: "thought",
            timestamp,
            text: `Prepared change set: ${artifact.changeSet.gitPatch.suggestedCommitMessage}`,
          });
        }
      }
    }
  }
  return events;
}

async function fetchAllJulesActivities(
  sessionId: string,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<JulesActivity[]> {
  const base = julesApiBase(env);
  const headers = julesHeaders(apiKey);
  const all: JulesActivity[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({ pageSize: "100" });
    if (pageToken) query.set("pageToken", pageToken);
    const res = await httpJson<{ activities?: JulesActivity[]; nextPageToken?: string }>(
      `${base}/sessions/${encodeURIComponent(sessionId)}/activities?${query.toString()}`,
      { headers, signal, label: "Google Jules API" },
    );
    if (Array.isArray(res.activities)) all.push(...res.activities);
    if (!res.nextPageToken) break;
    pageToken = res.nextPageToken;
  }
  return all;
}

async function fetchJulesSessionAndEvents(
  sessionId: string,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ session: JulesSession; events: TranscriptEvent[] }> {
  const base = julesApiBase(env);
  const headers = julesHeaders(apiKey);
  const [session, activities] = await Promise.all([
    httpJson<JulesSession>(`${base}/sessions/${encodeURIComponent(sessionId)}`, {
      headers,
      signal,
      label: "Google Jules API",
    }),
    fetchAllJulesActivities(sessionId, apiKey, env, signal).catch(() => []),
  ]);
  return { session, events: convertJulesActivitiesToEvents(activities) };
}

async function emitJulesDelta(
  turn: ProviderTurn,
  sessionId: string,
  julesSession: JulesSession,
  events: TranscriptEvent[],
  suppressUserPrompt?: string,
): Promise<number> {
  const seen = new Set(turn.session.syncedEventKeys ?? []);
  const delta = events.filter((e) => !seen.has(e.key));
  if (delta.length > 0) {
    await emitTranscriptEvents(delta, turn.emitUpdate, {
      mode: "prompt",
      suppressUserPrompt,
      allEvents: events,
    });
  }
  const state = (julesSession.state || "").toUpperCase();
  const prUrl = extractJulesPrUrl(julesSession);
  const transcript: ClaudeTranscript = {
    remoteId: sessionId,
    repo: extractJulesRepo(julesSession),
    title: julesSession.title || null,
    branch: julesSession.sourceContext?.githubRepoContext?.startingBranch || null,
    model: "jules",
    vmSessionId: null,
    lastTimestamp: julesSession.updateTime || new Date().toISOString(),
    turnComplete: TERMINAL_JULES_STATES.has(state) || state === "AWAITING_USER_FEEDBACK",
    hasStopMarker: TERMINAL_JULES_STATES.has(state),
    status: state || null,
    requiresAction: state === "AWAITING_PLAN_APPROVAL" || state === "AWAITING_USER_FEEDBACK",
    events,
    fetchedAt: new Date().toISOString(),
  };
  await turn.saveTranscript?.(sessionId, transcript);
  const nextKeys = [...new Set([...(turn.session.syncedEventKeys ?? []), ...events.map((e) => e.key)])].slice(-5_000);
  await turn.updateSession?.({
    repo: transcript.repo ?? turn.session.repo,
    branch: transcript.branch ?? turn.session.branch,
    title: turn.session.title || transcript.title,
    status: state || turn.session.status,
    url: julesSessionUrl(sessionId, julesSession),
    prUrl: prUrl ?? turn.session.prUrl,
    syncedEventCount: events.length,
    syncedEventKeys: nextKeys,
    lastSyncedAt: transcript.fetchedAt,
  });
  return delta.length;
}

async function approveJulesPlanApi(
  sessionId: string,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<void> {
  await httpJson(`${julesApiBase(env)}/sessions/${encodeURIComponent(sessionId)}:approvePlan`, {
    method: "POST",
    headers: julesHeaders(apiKey),
    body: {},
    signal,
    label: "Google Jules API",
  });
}

async function watchJulesApiSession(
  turn: ProviderTurn,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  {
    maxMinutes = watchMinutesFromEnv(env),
    suppressUserPrompt,
  }: { maxMinutes?: number; suppressUserPrompt?: string } = {},
): Promise<void> {
  const sessionId = turn.remoteId!;
  const pollMs = pollIntervalMsFromEnv(env, 5_000);
  const deadline = Date.now() + Math.max(maxMinutes, 0.05) * 60_000;
  let askedPlanApproval = false;

  while (true) {
    turn.signal.throwIfAborted();
    const { session, events } = await fetchJulesSessionAndEvents(sessionId, apiKey, env, turn.signal);
    await emitJulesDelta(turn, sessionId, session, events, suppressUserPrompt);

    const state = (session.state || "").toUpperCase();
    if (state === "AWAITING_PLAN_APPROVAL" && !askedPlanApproval) {
      askedPlanApproval = true;
      if (turn.requestPermission) {
        const toolCallId = `jules_plan_${sessionId}`;
        const toolCall = {
          toolCallId,
          title: `Approve Google Jules plan for session ${sessionId}`,
          kind: "other" as const,
          status: "pending" as const,
          rawInput: { sessionId, url: julesSessionUrl(sessionId, session) },
        };
        await turn.emitUpdate({ sessionUpdate: "tool_call", ...toolCall });
        const response = await turn.requestPermission({
          toolCall,
          options: [
            { optionId: "approve_plan", name: "Approve plan", kind: "allow_once" },
            { optionId: "cancel", name: "Wait / review later", kind: "reject_once" },
          ],
        }).catch(() => null);
        turn.signal.throwIfAborted();
        if (response?.outcome.outcome === "selected" && response.outcome.optionId === "approve_plan") {
          await approveJulesPlanApi(sessionId, apiKey, env, turn.signal);
          await turn.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
          await turn.emit("\n*Approved Jules execution plan.*\n\n");
          askedPlanApproval = false;
          await sleep(Math.min(pollMs, 1_000), turn.signal);
          continue;
        }
        await turn.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      }
      await turn.emit(
        `\n*Google Jules is awaiting plan approval. Send \`/approve\` here or review at ${julesSessionUrl(sessionId, session)}.*\n`,
      );
      return;
    }

    if (state === "AWAITING_USER_FEEDBACK") {
      await turn.emit(
        `\n*Google Jules is awaiting your reply. Send a message here to continue (${julesSessionUrl(sessionId, session)}).*\n`,
      );
      return;
    }

    if (TERMINAL_JULES_STATES.has(state)) {
      const prUrl = extractJulesPrUrl(session);
      const parts: string[] = [];
      if (prUrl) parts.push(`PR: ${prUrl}`);
      parts.push(julesSessionUrl(sessionId, session));
      await turn.emit(
        state === "FAILED"
          ? `\n---\nGoogle Jules session failed · ${parts.join(" · ")}\n`
          : `\n---\nGoogle Jules finished · ${parts.join(" · ")}\n`,
      );
      return;
    }

    if (Date.now() >= deadline) {
      await turn.emit(`\nStill running in Google Jules — send \`/watch\` to keep following. ${julesSessionUrl(sessionId, session)}\n`);
      return;
    }

    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 25)), turn.signal);
  }
}

async function runJulesViaCli(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const bin = julesBin(env);
  const trimmed = turn.prompt.trim();

  const pullMatch = trimmed.match(pullCommandPattern);
  if (turn.remoteId && pullMatch) {
    const args = ["remote", "pull", "--session", turn.remoteId];
    if (pullMatch[1]) args.push("--apply");
    const res = await execCommand(bin, args, {
      cwd: turn.cwd,
      env,
      signal: turn.signal,
      notFoundHint: `Could not find '${bin}' on PATH. Install @google/jules or set JULES_API_KEY.`,
    });
    if (res.code !== 0) {
      throw new Error(`jules remote pull failed: ${(res.stderr || res.stdout || `exit code ${res.code}`).trim()}`);
    }
    await turn.emit(res.stdout.trim() || `Pulled changes from Google Jules session \`${turn.remoteId}\`.`);
    return;
  }

  if (turn.remoteId) {
    throw new Error(
      "Follow-up messages in Google Jules require JULES_API_KEY (the `jules` CLI supports `new`, `list`, and `/pull`).",
    );
  }

  const { repo } = await resolveRepoAndBranch(turn.cwd);
  const args = ["remote", "new"];
  if (repo) args.push("--repo", repo);
  args.push("--session", turn.prompt);

  const res = await execCommand(bin, args, {
    cwd: turn.cwd,
    env,
    signal: turn.signal,
    notFoundHint: `Could not find '${bin}' on PATH. Install @google/jules (\`npm i -g @google/jules\`) or set JULES_API_KEY.`,
  });
  if (res.code !== 0) {
    throw new Error(`jules remote new failed: ${(res.stderr || res.stdout || `exit code ${res.code}`).trim()}`);
  }

  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const idMatch =
    combined.match(/jules\.google\.com\/session\/([A-Za-z0-9_-]+)/i) ||
    combined.match(/session(?:[\s_-]*id)?[:\s#]+([A-Za-z0-9_-]{4,128})/i);
  const sessionId = idMatch?.[1] || `cli_${Date.now()}`;
  await turn.remember(sessionId);
  turn.remoteId = sessionId;
  await turn.updateSession?.({
    repo: repo ?? undefined,
    url: julesSessionUrl(sessionId),
    status: "queued",
  });
  await turn.emit(
    `Started Google Jules session via CLI: ${julesSessionUrl(sessionId)}\n\n${combined}\n\n` +
    `*Tip: set \`JULES_API_KEY\` for live progress streaming, follow-up replies, and ACP plan approvals, or send \`/pull\` to pull patches via CLI.*`,
  );
}

export async function runJulesTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const apiKey = julesApiKey(env);
  const trimmed = turn.prompt.trim();

  if (!apiKey) {
    await runJulesViaCli(turn, env);
    return;
  }

  const pullMatch = trimmed.match(pullCommandPattern);
  if (turn.remoteId && pullMatch) {
    await runJulesViaCli(turn, env);
    return;
  }

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(julesAttachPattern);
    if (attachMatch && (attachMatch[1] || trimmed.includes("jules.google.com/session/"))) {
      const remoteId = normalizeJulesSessionId(attachMatch[2]);
      await turn.remember(remoteId);
      turn.remoteId = remoteId;
      await turn.emit(`Watching Google Jules session: ${julesSessionUrl(remoteId)}\n\n`);
      await watchJulesApiSession(turn, apiKey, env);
      return;
    }
  }

  if (turn.remoteId) {
    if (syncCommandPattern.test(trimmed)) {
      const { session, events } = await fetchJulesSessionAndEvents(turn.remoteId, apiKey, env, turn.signal);
      const count = await emitJulesDelta(turn, turn.remoteId, session, events);
      if (count === 0) {
        await turn.emit(`No new activities in Google Jules (${session.state || "unknown"}). ${julesSessionUrl(turn.remoteId, session)}`);
      }
      return;
    }

    if (approveCommandPattern.test(trimmed)) {
      await approveJulesPlanApi(turn.remoteId, apiKey, env, turn.signal);
      await turn.emit(`Approved Google Jules plan for \`${turn.remoteId}\`.\n\n`);
      if (env.CLOUD_ACP_WAIT_REPLY !== "0") {
        await watchJulesApiSession(turn, apiKey, env);
      }
      return;
    }

    const watchMatch = trimmed.match(watchCommandPattern);
    if (watchMatch) {
      const minutes = watchMatch[1] ? Number(watchMatch[1]) : watchMinutesFromEnv(env);
      await watchJulesApiSession(turn, apiKey, env, { maxMinutes: minutes });
      return;
    }

    await httpJson(`${julesApiBase(env)}/sessions/${encodeURIComponent(turn.remoteId)}:sendMessage`, {
      method: "POST",
      headers: julesHeaders(apiKey),
      body: { prompt: turn.prompt },
      signal: turn.signal,
      label: "Google Jules API",
    });

    if (env.CLOUD_ACP_WAIT_REPLY === "0") {
      await turn.emit(`Follow-up sent to Google Jules. ${julesSessionUrl(turn.remoteId)}`);
      return;
    }
    await watchJulesApiSession(turn, apiKey, env, { suppressUserPrompt: turn.prompt });
    return;
  }

  const { repo, branch } = await resolveRepoAndBranch(turn.cwd);
  if (!repo && env.CLOUD_ACP_ALLOW_NO_REPO !== "1") {
    throw new Error(
      `No Google Jules session was started: ${turn.cwd} is not a GitHub checkout with an origin remote.`,
    );
  }

  const gitNotice = await checkLocalGitCloudNotice(turn.cwd, "Google Jules");
  if (gitNotice) await turn.emit(gitNotice + "\n\n");

  const automationMode = turn.session.providerOptions?.automationMode ||
    (env.CLOUD_ACP_JULES_AUTOMATION_MODE === "MANUAL" ? "AUTOMATION_MODE_UNSPECIFIED" : "AUTO_CREATE_PR");
  const requirePlanApproval = (turn.session.providerOptions?.planApproval ||
    (env.CLOUD_ACP_JULES_REQUIRE_PLAN_APPROVAL === "1" ? "require" : "auto")) === "require";
  const title = sessionNameFromPrompt(turn.prompt) || undefined;

  const payload: Record<string, unknown> = {
    prompt: turn.prompt,
    ...(title ? { title } : {}),
    ...(repo
      ? {
          sourceContext: {
            source: `sources/github/${repo}`,
            githubRepoContext: { startingBranch: branch },
          },
        }
      : {}),
    automationMode,
    requirePlanApproval,
  };

  const created = await httpJson<JulesSession>(`${julesApiBase(env)}/sessions`, {
    method: "POST",
    headers: julesHeaders(apiKey),
    body: payload,
    signal: turn.signal,
    label: "Google Jules API",
  });

  const rawId = created.id || created.name;
  if (!rawId) throw new Error("Google Jules API did not return a session ID.");
  const sessionId = normalizeJulesSessionId(rawId);

  await turn.remember(sessionId);
  turn.remoteId = sessionId;
  await turn.updateSession?.({
    repo: repo ?? undefined,
    branch,
    title: created.title || title,
    status: created.state || "QUEUED",
    url: julesSessionUrl(sessionId, created),
  });

  const metaParts = [julesSessionUrl(sessionId, created)];
  if (repo) metaParts.push(`Repo: \`${repo}\` (\`${branch}\`)`);
  await turn.emit(`Started Google Jules session · ${metaParts.join(" · ")}\n\n`);

  if (env.CLOUD_ACP_WAIT_REPLY === "0") return;
  await watchJulesApiSession(turn, apiKey, env, { suppressUserPrompt: turn.prompt });
}

export async function loadJulesSession({ session, sessions, emitUpdate, env, signal }: SessionLoaderContext): Promise<void> {
  if (!session.remoteId) return;
  const apiKey = julesApiKey(env);
  let transcript = await sessions.getTranscript(session.remoteId).catch(() => undefined);

  if (apiKey && env.CLOUD_ACP_LOAD_REFRESH !== "0") {
    try {
      const { session: remote, events } = await fetchJulesSessionAndEvents(session.remoteId, apiKey, env, signal);
      transcript = {
        remoteId: session.remoteId,
        repo: extractJulesRepo(remote),
        title: remote.title || null,
        branch: remote.sourceContext?.githubRepoContext?.startingBranch || null,
        model: "jules",
        vmSessionId: null,
        lastTimestamp: remote.updateTime || new Date().toISOString(),
        turnComplete: TERMINAL_JULES_STATES.has((remote.state || "").toUpperCase()),
        hasStopMarker: TERMINAL_JULES_STATES.has((remote.state || "").toUpperCase()),
        status: remote.state || null,
        events,
        fetchedAt: new Date().toISOString(),
      };
      await sessions.saveTranscript(session.remoteId, transcript);
    } catch {
      // Keep cached transcript on transient network errors.
    }
  }

  if (transcript && transcript.events.length > 0) {
    await emitTranscriptEvents(transcript.events, emitUpdate, {
      mode: "load",
      allEvents: transcript.events,
    });
    return;
  }

  await emitUpdate({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `Google Jules session: ${session.url || julesSessionUrl(session.remoteId)}`,
    },
  });
}

export async function listJulesSessions(
  options: ListRemoteSessionsOptions = {},
): Promise<RemoteSessionSummary[]> {
  const env = options.env ?? process.env;
  const apiKey = julesApiKey(env);
  const filterSlug = options.repo || (options.cwd ? await readGitOriginSlug(options.cwd).catch(() => null) : null);

  if (apiKey) {
    const res = await httpJson<{ sessions?: JulesSession[] }>(`${julesApiBase(env)}/sessions?pageSize=50`, {
      headers: julesHeaders(apiKey),
      signal: options.signal,
      label: "Google Jules API",
    });
    const list = Array.isArray(res.sessions) ? res.sessions : [];
    return list
      .map((item): RemoteSessionSummary | null => {
        const rawId = item.id || item.name;
        if (!rawId) return null;
        const remoteId = normalizeJulesSessionId(rawId);
        const state = (item.state || "unknown").toLowerCase();
        return {
          provider: "jules",
          remoteId,
          title: item.title || null,
          status: state,
          repo: extractJulesRepo(item),
          branch: item.sourceContext?.githubRepoContext?.startingBranch || null,
          url: julesSessionUrl(remoteId, item),
          prUrl: extractJulesPrUrl(item),
          requiresAction: state === "awaiting_plan_approval" || state === "awaiting_user_feedback",
          updatedAt: item.updateTime || null,
          createdAt: item.createTime || null,
        };
      })
      .filter((item): item is RemoteSessionSummary => Boolean(item) && (!filterSlug || item!.repo === filterSlug));
  }

  const bin = julesBin(env);
  const res = await execCommand(bin, ["remote", "list", "--session"], {
    env,
    signal: options.signal,
    notFoundHint: "Set JULES_API_KEY or install @google/jules to list Google Jules sessions.",
  });
  if (res.code !== 0) {
    throw new Error(`jules remote list failed: ${(res.stderr || res.stdout || `exit code ${res.code}`).trim()}`);
  }
  const items: RemoteSessionSummary[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^id\b/i.test(line) || /^[-─]+$/.test(line)) continue;
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length === 0) continue;
    const remoteId = normalizeJulesSessionId(cols[0]);
    if (!/^[A-Za-z0-9_-]{3,128}$/.test(remoteId)) continue;
    items.push({
      provider: "jules",
      remoteId,
      title: cols[1] || null,
      status: (cols[2] || "unknown").toLowerCase(),
      url: julesSessionUrl(remoteId),
    });
  }
  return items;
}

function buildJulesAuthMethods(
  clientCapabilities: ClientCapabilities | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AuthMethod[] {
  if (!supportsTerminalAuth(clientCapabilities)) return [];
  return [
    {
      id: "jules-login",
      name: "Sign in to Google Jules",
      description: "Sign in to Google Jules CLI in your terminal (`jules login`).",
      type: "terminal",
      args: ["--login"],
      _meta: {
        "terminal-auth": {
          command: julesBin(env),
          args: ["login"],
          label: "Sign in to Google Jules",
        },
      },
    },
  ];
}

export const julesProvider: CloudProvider = {
  id: "jules",
  title: "Google Jules",
  description: "Google Jules async coding sessions via official v1alpha API or @google/jules CLI",
  accentColor: JULES_ACCENT_COLOR,
  run: runJulesTurn,
  loadSession: loadJulesSession,
  buildSessionConfig: buildJulesSessionConfig,
  applyConfigOption: applyJulesConfigOption,
  buildAuthMethods: buildJulesAuthMethods,
  async runLogin(env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const bin = julesBin(env);
    return runInteractiveLogin(
      bin,
      ["login"],
      `Could not find \`${bin}\`. Install \`npm i -g @google/jules\` or set JULES_API_KEY from https://jules.google.com/settings.`,
      env,
    );
  },
  listRemoteSessions: listJulesSessions,
  async checkStatus(env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
    const apiKey = julesApiKey(env);
    if (apiKey) {
      return {
        provider: "jules",
        displayName: "Google Jules",
        configured: true,
        ready: true,
        detail: `API key configured (${julesApiBase(env)})`,
      };
    }
    const bin = julesBin(env);
    const probe = await probeBinaryVersion(bin, ["--version"], env);
    if (probe.ok) {
      return {
        provider: "jules",
        displayName: "Google Jules",
        configured: true,
        ready: true,
        detail: `${probe.output} (${bin}; set JULES_API_KEY for full REST streaming)`,
      };
    }
    return {
      provider: "jules",
      displayName: "Google Jules",
      configured: false,
      ready: false,
      detail: "not configured (set JULES_API_KEY or install @google/jules)",
    };
  },
  async t3Registration({ env }) {
    const apiKey = julesApiKey(env);
    const entries: Array<{ name: string; value: string; sensitive?: boolean }> = [];
    if (apiKey) {
      entries.push({ name: "JULES_API_KEY", value: apiKey, sensitive: true });
    } else {
      const bin = julesBin(env);
      const probe = await probeBinaryVersion(bin, ["--version"], env);
      if (!probe.ok) return null;
      entries.push({ name: "CLOUD_ACP_JULES_BIN", value: bin, sensitive: false });
    }
    return {
      providerId: "acpRegistry_jules_cloud",
      displayName: "Google Jules",
      accentColor: JULES_ACCENT_COLOR,
      commandArgs: ["jules"],
      env: entries,
    };
  },
};
