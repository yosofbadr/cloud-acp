import { createHash } from "node:crypto";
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
  httpJson,
  parseNamedEnvOptions,
  pollIntervalMsFromEnv,
  resolveRepoAndBranch,
  sleep,
  watchMinutesFromEnv,
} from "./utils.js";

export const CURSOR_ACCENT_COLOR = "#00b4d8";
const DEFAULT_CURSOR_API_URL = "https://api.cursor.com";

const DEFAULT_CURSOR_MODELS: NamedOption[] = [
  { id: "default", name: "Default (Cursor Cloud)", description: "Use the account default model in Cursor Cloud Agents" },
  { id: "composer-2", name: "Composer 2", description: "Cursor's native coding model" },
  { id: "claude-4.5-sonnet-thinking", name: "Claude 4.5 Sonnet (Thinking)", description: "Anthropic Sonnet with extended thinking in Cursor" },
  { id: "gpt-5.4", name: "GPT-5.4", description: "OpenAI GPT-5.4 in Cursor Cloud Agents" },
];

const TERMINAL_AGENT_STATES = new Set(["FINISHED", "FAILED", "ERROR", "STOPPED", "CANCELLED", "EXPIRED"]);
const TERMINAL_RUN_STATES = new Set(["FINISHED", "FAILED", "ERROR", "CANCELLED", "STOPPED"]);

interface CursorAgentRecord {
  id?: string;
  name?: string;
  status?: string;
  model?: string | { id?: string };
  source?: {
    repository?: string;
    ref?: string;
  };
  repos?: Array<{ url?: string; startingRef?: string }>;
  target?: {
    url?: string;
    prUrl?: string;
    branchName?: string;
    autoCreatePr?: boolean;
  };
  url?: string;
  prUrl?: string;
  branchName?: string;
  summary?: string;
  createdAt?: string;
  updatedAt?: string;
  runId?: string;
  latestRunId?: string;
}

interface CursorConversationMessage {
  id?: string;
  type?: string;
  role?: string;
  text?: string;
  content?: string;
  createdAt?: string;
}

interface CursorRunRecord {
  id?: string;
  runId?: string;
  status?: string;
  output?: string;
  summary?: string;
  messages?: CursorConversationMessage[];
  error?: string | { message?: string };
}

function cursorApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = (
    env.CLOUD_ACP_CURSOR_API_KEY ||
    env.CURSOR_AGENTS_API_KEY ||
    env.CURSOR_API_KEY ||
    ""
  ).trim();
  return key || null;
}

function cursorApiBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CLOUD_ACP_CURSOR_API_URL || DEFAULT_CURSOR_API_URL).replace(/\/+$/, "");
}

function cursorApiVersion(env: NodeJS.ProcessEnv = process.env): "v0" | "v1" {
  return env.CLOUD_ACP_CURSOR_API_VERSION?.trim().toLowerCase() === "v1" ? "v1" : "v0";
}

function cursorAuthHeaders(apiKey: string): Record<string, string> {
  // Cursor Cloud Agents API accepts HTTP Basic auth (API key as username, empty password) across v0 and v1.
  const token = Buffer.from(`${apiKey}:`).toString("base64");
  return { authorization: `Basic ${token}` };
}

function cursorAgentUrl(agentId: string, record?: CursorAgentRecord): string {
  return record?.target?.url || record?.url || `https://cursor.com/agents?selectedBcId=${encodeURIComponent(agentId)}`;
}

export function extractCursorAgentId(text: string): string | null {
  const trimmed = text.trim();
  if (/^bc[-_][A-Za-z0-9_-]{4,120}$/.test(trimmed)) return trimmed;
  const query = trimmed.match(/[?&]selectedBcId=(bc[-_][A-Za-z0-9_-]{4,120})/i);
  if (query) return query[1];
  const path = trimmed.match(/cursor\.com\/agents\/(bc[-_][A-Za-z0-9_-]{4,120})/i);
  if (path) return path[1];
  return null;
}

const cursorAttachPattern =
  /^(?:\/?(attach|watch)\s+)?(?:https:\/\/cursor\.com\/agents(?:\?selectedBcId=|\/))?(bc[-_][A-Za-z0-9_-]{4,120})\S*$/i;
const syncCommandPattern = /^\/?(?:sync|refresh)$/i;
const watchCommandPattern = /^\/?watch(?:\s+(\d+(?:\.\d+)?))?$/i;
const stopCommandPattern = /^\/?(?:stop|cancel)$/i;

export function cursorModelOptions(env: NodeJS.ProcessEnv = process.env): NamedOption[] {
  const custom = parseNamedEnvOptions(
    env.CLOUD_ACP_CURSOR_MODELS,
    env.CLOUD_ACP_CURSOR_MODEL,
    "Configured model for Cursor Cloud Agents",
  );
  if (custom.length > 0) {
    return [
      { id: "default", name: "Default (Cursor Cloud)", description: "Use the account default model in Cursor Cloud Agents" },
      ...custom.filter((item) => item.id !== "default"),
    ];
  }
  return DEFAULT_CURSOR_MODELS;
}

export function buildCursorSessionConfig(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  const models = cursorModelOptions(env);
  const defaultModel = env.CLOUD_ACP_CURSOR_MODEL?.trim() || "default";
  const currentModel = session?.selectedModel || defaultModel;
  const defaultAutoPr = env.CLOUD_ACP_CURSOR_AUTO_PR === "0" || env.CLOUD_ACP_CURSOR_AUTO_PR === "false" ? "false" : "true";
  const currentAutoPr = session?.providerOptions?.autoCreatePr || defaultAutoPr;

  return {
    configOptions: [
      {
        id: "model",
        name: "Model",
        description: "Model used by Cursor Cloud Agents",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: models.map((m) => ({ value: m.id, name: m.name, description: m.description })),
      },
      {
        id: "auto_create_pr",
        name: "Auto-create PR",
        description: "Automatically open a GitHub pull request when Cursor finishes",
        type: "select",
        currentValue: currentAutoPr,
        options: [
          { value: "true", name: "Enabled", description: "Automatically open a pull request for changes" },
          { value: "false", name: "Disabled", description: "Push branch only without opening a pull request" },
        ],
      },
    ],
  };
}

export function applyCursorConfigOption(
  session: Partial<SessionRecord>,
  configId: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  if (configId === "model") {
    if (typeof value !== "string" || !value.trim()) throw new Error("Expected a non-empty model value");
    const clean = value.trim();
    if (clean === "default") delete session.selectedModel;
    else session.selectedModel = clean;
    return buildCursorSessionConfig(session, env);
  }
  if (configId === "auto_create_pr") {
    if (value !== "true" && value !== "false") {
      throw new Error(`Expected 'true' or 'false' for auto_create_pr, got: ${String(value)}`);
    }
    session.providerOptions = { ...(session.providerOptions ?? {}), autoCreatePr: value };
    return buildCursorSessionConfig(session, env);
  }
  throw new Error(`Unknown Cursor Cloud config option: ${configId}`);
}

function stableCursorMessageKey(index: number, role: string, text: string): string {
  // Cursor v0 docs note message IDs can change across reads; hash ordinal + role + text for stable deltas.
  const digest = createHash("sha1").update(`${index}:${role}:${text}`).digest("hex").slice(0, 16);
  return `cursor:${index}:${role}:${digest}`;
}

function normalizeCursorMessages(
  messages: CursorConversationMessage[],
  model: string | null,
): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const text = (typeof msg.text === "string" ? msg.text : typeof msg.content === "string" ? msg.content : "").trim();
    if (!text) continue;
    const rawRole = (msg.type || msg.role || "").toLowerCase();
    const isUser = rawRole === "user_message" || rawRole === "user";
    const key = stableCursorMessageKey(i, isUser ? "user" : "assistant", text);
    const timestamp = typeof msg.createdAt === "string" ? msg.createdAt : null;
    if (isUser) {
      events.push({ key, kind: "user", timestamp, text });
    } else {
      events.push({ key, kind: "assistant", timestamp, text, model });
    }
  }
  return events;
}

function normalizeAgentRepo(record: CursorAgentRecord): string | null {
  const raw = record.source?.repository || record.repos?.[0]?.url || "";
  return parseRepoSlug(raw);
}

function normalizeAgentModel(record: CursorAgentRecord): string | null {
  if (typeof record.model === "string" && record.model.trim()) return record.model.trim();
  if (record.model && typeof record.model === "object" && typeof record.model.id === "string") {
    return record.model.id.trim() || null;
  }
  return null;
}

async function fetchCursorAgentState(
  agentId: string,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  runId?: string,
): Promise<{
  agent: CursorAgentRecord;
  events: TranscriptEvent[];
  terminal: boolean;
  failed: boolean;
}> {
  const base = cursorApiBase(env);
  const version = cursorApiVersion(env);
  const headers = cursorAuthHeaders(apiKey);
  const agent = await httpJson<CursorAgentRecord>(`${base}/${version}/agents/${encodeURIComponent(agentId)}`, {
    headers,
    signal,
    label: "Cursor Cloud API",
  });

  const model = normalizeAgentModel(agent);
  let messages: CursorConversationMessage[] = [];
  let runStatus: string | undefined;

  if (version === "v1") {
    const activeRunId = runId || agent.latestRunId || agent.runId;
    if (activeRunId) {
      const run = await httpJson<CursorRunRecord>(
        `${base}/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(activeRunId)}`,
        { headers, signal, label: "Cursor Cloud API" },
      ).catch(() => null);
      if (run) {
        runStatus = run.status;
        if (Array.isArray(run.messages)) {
          messages = run.messages;
        } else if (typeof run.output === "string" && run.output.trim()) {
          messages = [{ role: "assistant", text: run.output }];
        } else if (typeof run.summary === "string" && run.summary.trim()) {
          messages = [{ role: "assistant", text: run.summary }];
        }
      }
    }
  } else {
    const convo = await httpJson<{ messages?: CursorConversationMessage[] }>(
      `${base}/v0/agents/${encodeURIComponent(agentId)}/conversation`,
      { headers, signal, label: "Cursor Cloud API" },
    ).catch(() => ({ messages: [] }));
    if (Array.isArray(convo.messages)) messages = convo.messages;
  }

  const events = normalizeCursorMessages(messages, model);
  const statusUpper = String(runStatus || agent.status || "").toUpperCase();
  const terminal = version === "v1" && runStatus
    ? TERMINAL_RUN_STATES.has(statusUpper)
    : TERMINAL_AGENT_STATES.has(statusUpper);
  const failed = statusUpper === "FAILED" || statusUpper === "ERROR";

  return { agent, events, terminal, failed };
}

function buildCursorTranscript(
  agentId: string,
  agent: CursorAgentRecord,
  events: TranscriptEvent[],
  terminal: boolean,
): ClaudeTranscript {
  return {
    remoteId: agentId,
    repo: normalizeAgentRepo(agent),
    title: agent.name || null,
    branch: agent.target?.branchName || agent.branchName || null,
    model: normalizeAgentModel(agent),
    vmSessionId: null,
    lastTimestamp: agent.updatedAt || new Date().toISOString(),
    turnComplete: terminal,
    hasStopMarker: terminal,
    status: agent.status || null,
    events,
    fetchedAt: new Date().toISOString(),
  };
}

async function emitCursorDelta(
  turn: ProviderTurn,
  agentId: string,
  agent: CursorAgentRecord,
  events: TranscriptEvent[],
  terminal: boolean,
  suppressUserPrompt?: string,
): Promise<number> {
  const seen = new Set(turn.session.syncedEventKeys ?? []);
  const delta = events.filter((event) => !seen.has(event.key));
  if (delta.length > 0) {
    await emitTranscriptEvents(delta, turn.emitUpdate, {
      mode: "prompt",
      suppressUserPrompt,
      allEvents: events,
    });
  }
  const transcript = buildCursorTranscript(agentId, agent, events, terminal);
  await turn.saveTranscript?.(agentId, transcript);
  const nextKeys = [...new Set([...(turn.session.syncedEventKeys ?? []), ...events.map((e) => e.key)])].slice(-5_000);
  await turn.updateSession?.({
    repo: transcript.repo ?? turn.session.repo,
    branch: transcript.branch ?? turn.session.branch,
    title: turn.session.title || transcript.title,
    status: agent.status ?? turn.session.status,
    url: cursorAgentUrl(agentId, agent),
    prUrl: agent.target?.prUrl || agent.prUrl || turn.session.prUrl,
    syncedEventCount: events.length,
    syncedEventKeys: nextKeys,
    lastSyncedAt: transcript.fetchedAt,
  });
  return delta.length;
}

async function watchCursorAgent(
  turn: ProviderTurn,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  {
    maxMinutes = watchMinutesFromEnv(env),
    runId,
    suppressUserPrompt,
    requireNewAssistant = false,
  }: {
    maxMinutes?: number;
    runId?: string;
    suppressUserPrompt?: string;
    requireNewAssistant?: boolean;
  } = {},
): Promise<CursorAgentRecord | null> {
  const agentId = turn.remoteId!;
  const pollMs = pollIntervalMsFromEnv(env, 5_000);
  const deadline = Date.now() + Math.max(maxMinutes, 0.05) * 60_000;
  let lastAgent: CursorAgentRecord | null = null;
  let sawAssistantAfterStart = !requireNewAssistant;
  const initialCount = (turn.session.syncedEventKeys ?? []).length;

  while (true) {
    turn.signal.throwIfAborted();
    const { agent, events, terminal, failed } = await fetchCursorAgentState(agentId, apiKey, env, turn.signal, runId);
    lastAgent = agent;
    const emitted = await emitCursorDelta(turn, agentId, agent, events, terminal, suppressUserPrompt);
    if (emitted > 0 && events.length > initialCount && events.some((e) => e.kind === "assistant")) {
      sawAssistantAfterStart = true;
    }

    if (terminal && (sawAssistantAfterStart || failed || events.length > 0)) {
      if (failed) {
        const detail = agent.summary ? `: ${agent.summary}` : "";
        await turn.emit(`\nCursor Cloud agent ended with status \`${agent.status}\`${detail}. ${cursorAgentUrl(agentId, agent)}\n`);
      } else {
        const parts: string[] = [];
        const branch = agent.target?.branchName || agent.branchName;
        const prUrl = agent.target?.prUrl || agent.prUrl;
        if (branch) parts.push(`Branch: \`${branch}\``);
        if (prUrl) parts.push(`PR: ${prUrl}`);
        parts.push(cursorAgentUrl(agentId, agent));
        await turn.emit(`\n---\nCursor Cloud finished · ${parts.join(" · ")}\n`);
      }
      return lastAgent;
    }

    if (Date.now() >= deadline) {
      await turn.emit(`\nStill running in Cursor Cloud — send \`/watch\` to keep following. ${cursorAgentUrl(agentId, agent)}\n`);
      return lastAgent;
    }

    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 25)), turn.signal);
  }
}

export async function runCursorTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const apiKey = cursorApiKey(env);
  if (!apiKey) {
    throw new Error(
      "Cursor Cloud requires an API key. Set CURSOR_AGENTS_API_KEY (or CURSOR_API_KEY) from your Cursor dashboard.",
    );
  }

  const trimmed = turn.prompt.trim();
  const base = cursorApiBase(env);
  const version = cursorApiVersion(env);
  const headers = cursorAuthHeaders(apiKey);

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(cursorAttachPattern);
    if (attachMatch) {
      const remoteId = attachMatch[2];
      await turn.remember(remoteId);
      turn.remoteId = remoteId;
      await turn.emit(`Watching Cursor Cloud agent: ${cursorAgentUrl(remoteId)}\n\n`);
      await watchCursorAgent(turn, apiKey, env);
      return;
    }
  }

  if (turn.remoteId) {
    if (syncCommandPattern.test(trimmed)) {
      const { agent, events, terminal } = await fetchCursorAgentState(turn.remoteId, apiKey, env, turn.signal);
      const count = await emitCursorDelta(turn, turn.remoteId, agent, events, terminal);
      if (count === 0) {
        await turn.emit(`No new messages from Cursor Cloud yet (${agent.status || "unknown"}). ${cursorAgentUrl(turn.remoteId, agent)}`);
      }
      return;
    }

    const watchMatch = trimmed.match(watchCommandPattern);
    if (watchMatch) {
      const minutes = watchMatch[1] ? Number(watchMatch[1]) : watchMinutesFromEnv(env);
      await watchCursorAgent(turn, apiKey, env, { maxMinutes: minutes });
      return;
    }

    if (stopCommandPattern.test(trimmed)) {
      if (version === "v1") {
        const agent = await httpJson<CursorAgentRecord>(`${base}/v1/agents/${encodeURIComponent(turn.remoteId)}`, {
          headers,
          signal: turn.signal,
          label: "Cursor Cloud API",
        });
        const runId = agent.latestRunId || agent.runId;
        if (runId) {
          await httpJson(`${base}/v1/agents/${encodeURIComponent(turn.remoteId)}/runs/${encodeURIComponent(runId)}/cancel`, {
            method: "POST",
            headers,
            body: {},
            signal: turn.signal,
            label: "Cursor Cloud API",
          });
        }
      } else {
        await httpJson(`${base}/v0/agents/${encodeURIComponent(turn.remoteId)}/stop`, {
          method: "POST",
          headers,
          body: {},
          signal: turn.signal,
          label: "Cursor Cloud API",
        });
      }
      await turn.emit(`Requested stop for Cursor Cloud agent \`${turn.remoteId}\`.`);
      return;
    }

    let runId: string | undefined;
    if (version === "v1") {
      const res = await httpJson<{ id?: string; runId?: string }>(
        `${base}/v1/agents/${encodeURIComponent(turn.remoteId)}/runs`,
        {
          method: "POST",
          headers,
          body: { prompt: { text: turn.prompt } },
          signal: turn.signal,
          label: "Cursor Cloud API",
        },
      );
      runId = res.runId || res.id;
    } else {
      await httpJson(`${base}/v0/agents/${encodeURIComponent(turn.remoteId)}/followup`, {
        method: "POST",
        headers,
        body: { prompt: { text: turn.prompt } },
        signal: turn.signal,
        label: "Cursor Cloud API",
      });
    }

    if (env.CLOUD_ACP_WAIT_REPLY === "0") {
      await turn.emit(`Follow-up sent to Cursor Cloud. ${cursorAgentUrl(turn.remoteId)}`);
      return;
    }
    await watchCursorAgent(turn, apiKey, env, {
      runId,
      suppressUserPrompt: turn.prompt,
      requireNewAssistant: true,
    });
    return;
  }

  const { repo, repoUrl, branch } = await resolveRepoAndBranch(turn.cwd);
  if (!repoUrl && env.CLOUD_ACP_ALLOW_NO_REPO !== "1") {
    throw new Error(
      `No Cursor Cloud agent was started: ${turn.cwd} is not a GitHub checkout with an origin remote.`,
    );
  }

  const gitNotice = await checkLocalGitCloudNotice(turn.cwd, "Cursor Cloud");
  if (gitNotice) await turn.emit(gitNotice + "\n\n");

  const model = turn.session.selectedModel || env.CLOUD_ACP_CURSOR_MODEL || "";
  const autoCreatePr = (turn.session.providerOptions?.autoCreatePr ??
    (env.CLOUD_ACP_CURSOR_AUTO_PR === "0" || env.CLOUD_ACP_CURSOR_AUTO_PR === "false" ? "false" : "true")) === "true";

  let payload: Record<string, unknown>;
  if (version === "v1") {
    payload = {
      prompt: { text: turn.prompt },
      ...(repoUrl ? { repos: [{ url: repoUrl, startingRef: branch }] } : {}),
      ...(model && model !== "default" ? { model: { id: model } } : {}),
      autoCreatePR: autoCreatePr,
    };
  } else {
    payload = {
      prompt: { text: turn.prompt },
      ...(repoUrl ? { source: { repository: repoUrl, ref: branch } } : {}),
      ...(model && model !== "default" ? { model } : {}),
      target: { autoCreatePr },
    };
  }

  const created = await httpJson<CursorAgentRecord>(`${base}/${version}/agents`, {
    method: "POST",
    headers,
    body: payload,
    signal: turn.signal,
    label: "Cursor Cloud API",
  });
  const agentId = created.id;
  if (!agentId) {
    throw new Error("Cursor Cloud API did not return an agent ID.");
  }

  await turn.remember(agentId);
  turn.remoteId = agentId;
  await turn.updateSession?.({
    repo: repo ?? undefined,
    branch: created.target?.branchName || created.branchName || branch,
    title: created.name || turn.session.title,
    status: created.status || "CREATING",
    url: cursorAgentUrl(agentId, created),
  });

  const metaParts = [cursorAgentUrl(agentId, created)];
  if (model && model !== "default") metaParts.push(`Model: \`${model}\``);
  if (repo) metaParts.push(`Repo: \`${repo}\``);
  await turn.emit(`Started Cursor Cloud agent · ${metaParts.join(" · ")}\n\n`);

  if (env.CLOUD_ACP_WAIT_REPLY === "0") return;

  await watchCursorAgent(turn, apiKey, env, {
    runId: created.latestRunId || created.runId,
    suppressUserPrompt: turn.prompt,
  });
}

export async function loadCursorSession({ session, sessions, emitUpdate, env, signal }: SessionLoaderContext): Promise<void> {
  if (!session.remoteId) return;
  const apiKey = cursorApiKey(env);
  let transcript = await sessions.getTranscript(session.remoteId).catch(() => undefined);

  if (apiKey && env.CLOUD_ACP_LOAD_REFRESH !== "0") {
    try {
      const { agent, events, terminal } = await fetchCursorAgentState(session.remoteId, apiKey, env, signal);
      transcript = buildCursorTranscript(session.remoteId, agent, events, terminal);
      await sessions.saveTranscript(session.remoteId, transcript);
    } catch {
      // Fall back to cached transcript if API is temporarily unreachable.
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
      text: `Cursor Cloud agent: ${session.url || cursorAgentUrl(session.remoteId)}`,
    },
  });
}

export async function listCursorCloudAgents(
  options: ListRemoteSessionsOptions = {},
): Promise<RemoteSessionSummary[]> {
  const env = options.env ?? process.env;
  const apiKey = cursorApiKey(env);
  if (!apiKey) {
    throw new Error("Cursor Cloud requires CURSOR_AGENTS_API_KEY (or CURSOR_API_KEY) to list remote agents.");
  }
  const base = cursorApiBase(env);
  const version = cursorApiVersion(env);
  const headers = cursorAuthHeaders(apiKey);
  const filterSlug = options.repo || (options.cwd ? await readGitOriginSlug(options.cwd).catch(() => null) : null);

  const response = await httpJson<{ agents?: CursorAgentRecord[]; data?: CursorAgentRecord[] }>(
    `${base}/${version}/agents?limit=50`,
    { headers, signal: options.signal, label: "Cursor Cloud API" },
  );
  const raw = Array.isArray(response.agents) ? response.agents : (Array.isArray(response.data) ? response.data : []);
  return raw
    .filter((item): item is CursorAgentRecord & { id: string } => typeof item.id === "string" && Boolean(item.id))
    .map((item) => {
      const repo = normalizeAgentRepo(item);
      return {
        provider: "cursor" as const,
        remoteId: item.id,
        title: item.name || null,
        status: (item.status || "unknown").toLowerCase(),
        repo,
        branch: item.target?.branchName || item.branchName || null,
        model: normalizeAgentModel(item),
        url: cursorAgentUrl(item.id, item),
        prUrl: item.target?.prUrl || item.prUrl || null,
        updatedAt: item.updatedAt || null,
        createdAt: item.createdAt || null,
      };
    })
    .filter((item) => !filterSlug || item.repo === filterSlug);
}

export const cursorProvider: CloudProvider = {
  id: "cursor",
  title: "Cursor Cloud",
  description: "Cursor Cloud Agents via official api.cursor.com REST API",
  accentColor: CURSOR_ACCENT_COLOR,
  run: runCursorTurn,
  loadSession: loadCursorSession,
  buildSessionConfig: buildCursorSessionConfig,
  applyConfigOption: applyCursorConfigOption,
  buildAuthMethods(_clientCapabilities: ClientCapabilities | undefined): AuthMethod[] {
    return [];
  },
  listRemoteSessions: listCursorCloudAgents,
  async checkStatus(env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
    const key = cursorApiKey(env);
    if (!key) {
      return {
        provider: "cursor",
        displayName: "Cursor Cloud",
        configured: false,
        ready: false,
        detail: "not configured (set CURSOR_AGENTS_API_KEY or CURSOR_API_KEY)",
      };
    }
    return {
      provider: "cursor",
      displayName: "Cursor Cloud",
      configured: true,
      ready: true,
      detail: `API key configured (${cursorApiVersion(env)} @ ${cursorApiBase(env)})`,
    };
  },
  async t3Registration({ env }) {
    const key = cursorApiKey(env);
    if (!key) return null;
    const entries = [
      { name: "CURSOR_AGENTS_API_KEY", value: key, sensitive: true },
    ];
    if (env.CLOUD_ACP_CURSOR_API_VERSION) {
      entries.push({ name: "CLOUD_ACP_CURSOR_API_VERSION", value: env.CLOUD_ACP_CURSOR_API_VERSION, sensitive: false });
    }
    return {
      providerId: "acpRegistry_cursor_cloud",
      displayName: "Cursor Cloud",
      accentColor: CURSOR_ACCENT_COLOR,
      commandArgs: ["cursor"],
      env: entries,
    };
  },
};
