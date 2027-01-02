import { createHash } from "node:crypto";
import type { AuthMethod, ClientCapabilities, SessionConfigOption } from "@agentclientprotocol/sdk";
import {
  emitTranscriptEvents,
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
  sessionNameFromPrompt,
  sleep,
  watchMinutesFromEnv,
} from "./utils.js";

export const DEVIN_ACCENT_COLOR = "#14b8a6";
const DEFAULT_DEVIN_API_URL = "https://api.devin.ai/v1";

const TERMINAL_DEVIN_STATES = new Set(["finished", "expired", "stopped"]);
const PAUSED_DEVIN_STATES = new Set(["blocked", "suspend_requested", "suspend_requested_frontend"]);

interface DevinMessage {
  type?: string;
  message?: string;
  timestamp?: string;
  username?: string;
}

interface DevinSessionRecord {
  session_id?: string;
  url?: string;
  title?: string;
  status?: string;
  status_enum?: string;
  created_at?: string;
  updated_at?: string;
  pull_request?: { url?: string } | null;
  structured_output?: unknown;
  messages?: DevinMessage[];
}

function devinApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = (env.CLOUD_ACP_DEVIN_API_KEY || env.DEVIN_API_KEY || "").trim();
  return key || null;
}

function devinApiBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CLOUD_ACP_DEVIN_API_URL || DEFAULT_DEVIN_API_URL).replace(/\/+$/, "");
}

function devinHeaders(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}` };
}

function devinSessionUrl(sessionId: string, record?: DevinSessionRecord): string {
  return record?.url || `https://app.devin.ai/sessions/${encodeURIComponent(sessionId)}`;
}

const devinAttachPattern =
  /^(?:\/?(attach|watch)\s+)?(?:https:\/\/app\.devin\.ai\/sessions\/)?((?:devin-|sess_)[A-Za-z0-9_-]{4,120})\S*$/i;
const syncCommandPattern = /^\/?(?:sync|refresh)$/i;
const watchCommandPattern = /^\/?watch(?:\s+(\d+(?:\.\d+)?))?$/i;

export function devinPlaybookOptions(env: NodeJS.ProcessEnv = process.env): NamedOption[] {
  return parseNamedEnvOptions(
    env.CLOUD_ACP_DEVIN_PLAYBOOKS,
    env.CLOUD_ACP_DEVIN_PLAYBOOK,
    "Devin playbook ID",
  );
}

export function buildDevinSessionConfig(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  const defaultAcu = env.CLOUD_ACP_DEVIN_MAX_ACU?.trim() || "default";
  const currentAcu = session?.providerOptions?.maxAcuLimit || defaultAcu;
  const configOptions: SessionConfigOption[] = [
    {
      id: "max_acu_limit",
      name: "ACU limit",
      description: "Maximum ACU budget for the Devin session",
      type: "select",
      currentValue: currentAcu,
      options: [
        { value: "default", name: "Default", description: "Use account default ACU limit" },
        { value: "5", name: "5 ACUs", description: "Cap session at 5 ACUs" },
        { value: "10", name: "10 ACUs", description: "Cap session at 10 ACUs" },
        { value: "25", name: "25 ACUs", description: "Cap session at 25 ACUs" },
        { value: "50", name: "50 ACUs", description: "Cap session at 50 ACUs" },
      ],
    },
  ];

  const playbooks = devinPlaybookOptions(env);
  if (playbooks.length > 0) {
    const defaultPlaybook = env.CLOUD_ACP_DEVIN_PLAYBOOK?.trim() || "default";
    const currentPlaybook = session?.providerOptions?.playbookId || defaultPlaybook;
    configOptions.push({
      id: "playbook",
      name: "Playbook",
      description: "Devin playbook ID for new sessions",
      type: "select",
      currentValue: currentPlaybook,
      options: [
        { value: "default", name: "None", description: "No playbook" },
        ...playbooks.map((p) => ({ value: p.id, name: p.name, description: p.description })),
      ],
    });
  }

  return { configOptions };
}

export function applyDevinConfigOption(
  session: Partial<SessionRecord>,
  configId: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  if (configId === "max_acu_limit") {
    if (typeof value !== "string" || (value !== "default" && !/^\d+$/.test(value))) {
      throw new Error(`Unsupported Devin max_acu_limit: ${String(value)}`);
    }
    const next = { ...(session.providerOptions ?? {}) };
    if (value === "default") delete next.maxAcuLimit;
    else next.maxAcuLimit = value;
    session.providerOptions = next;
    return buildDevinSessionConfig(session, env);
  }
  if (configId === "playbook") {
    if (typeof value !== "string" || !value.trim()) throw new Error("Expected a non-empty playbook value");
    const clean = value.trim();
    const next = { ...(session.providerOptions ?? {}) };
    if (clean === "default") delete next.playbookId;
    else next.playbookId = clean;
    session.providerOptions = next;
    return buildDevinSessionConfig(session, env);
  }
  throw new Error(`Unknown Devin Cloud config option: ${configId}`);
}

function normalizeDevinMessages(messages: DevinMessage[]): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const text = (msg.message || "").trim();
    if (!text) continue;
    const isUser = msg.type === "user_message" || msg.type === "initial_user_message";
    const digest = createHash("sha1").update(`${i}:${isUser ? "user" : "devin"}:${text}`).digest("hex").slice(0, 16);
    const key = `devin:${i}:${digest}`;
    const timestamp = msg.timestamp || null;
    if (isUser) {
      events.push({ key, kind: "user", timestamp, text });
    } else {
      events.push({ key, kind: "assistant", timestamp, text, model: "devin" });
    }
  }
  return events;
}

async function fetchDevinSession(
  sessionId: string,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<DevinSessionRecord> {
  return httpJson<DevinSessionRecord>(`${devinApiBase(env)}/sessions/${encodeURIComponent(sessionId)}`, {
    headers: devinHeaders(apiKey),
    signal,
    label: "Devin API",
  });
}

async function emitDevinDelta(
  turn: ProviderTurn,
  sessionId: string,
  record: DevinSessionRecord,
  suppressUserPrompt?: string,
): Promise<number> {
  const events = normalizeDevinMessages(record.messages ?? []);
  const seen = new Set(turn.session.syncedEventKeys ?? []);
  const delta = events.filter((event) => !seen.has(event.key));
  if (delta.length > 0) {
    await emitTranscriptEvents(delta, turn.emitUpdate, {
      mode: "prompt",
      suppressUserPrompt,
      allEvents: events,
    });
  }
  const state = (record.status_enum || record.status || "").toLowerCase();
  const transcript: ClaudeTranscript = {
    remoteId: sessionId,
    repo: turn.session.repo ?? null,
    title: record.title || null,
    branch: turn.session.branch ?? null,
    model: "devin",
    vmSessionId: null,
    lastTimestamp: record.updated_at || new Date().toISOString(),
    turnComplete: TERMINAL_DEVIN_STATES.has(state) || PAUSED_DEVIN_STATES.has(state),
    hasStopMarker: TERMINAL_DEVIN_STATES.has(state),
    status: state || null,
    requiresAction: state === "blocked",
    events,
    fetchedAt: new Date().toISOString(),
  };
  await turn.saveTranscript?.(sessionId, transcript);
  const nextKeys = [...new Set([...(turn.session.syncedEventKeys ?? []), ...events.map((e) => e.key)])].slice(-5_000);
  await turn.updateSession?.({
    title: turn.session.title || record.title || undefined,
    status: state || turn.session.status,
    url: devinSessionUrl(sessionId, record),
    prUrl: record.pull_request?.url ?? turn.session.prUrl,
    syncedEventCount: events.length,
    syncedEventKeys: nextKeys,
    lastSyncedAt: transcript.fetchedAt,
  });
  return delta.length;
}

async function watchDevinSession(
  turn: ProviderTurn,
  apiKey: string,
  env: NodeJS.ProcessEnv,
  { maxMinutes = watchMinutesFromEnv(env), suppressUserPrompt }: { maxMinutes?: number; suppressUserPrompt?: string } = {},
): Promise<void> {
  const sessionId = turn.remoteId!;
  const pollMs = pollIntervalMsFromEnv(env, 5_000);
  const deadline = Date.now() + Math.max(maxMinutes, 0.05) * 60_000;

  while (true) {
    turn.signal.throwIfAborted();
    const record = await fetchDevinSession(sessionId, apiKey, env, turn.signal);
    await emitDevinDelta(turn, sessionId, record, suppressUserPrompt);

    const state = (record.status_enum || record.status || "").toLowerCase();
    if (PAUSED_DEVIN_STATES.has(state)) {
      await turn.emit(
        `\n*Devin is ${state === "blocked" ? "waiting for your reply" : "paused"} — send a message here to resume (${devinSessionUrl(sessionId, record)}).*\n`,
      );
      return;
    }

    if (TERMINAL_DEVIN_STATES.has(state)) {
      const parts: string[] = [];
      if (record.pull_request?.url) parts.push(`PR: ${record.pull_request.url}`);
      parts.push(devinSessionUrl(sessionId, record));
      await turn.emit(`\n---\nDevin Cloud finished (\`${state}\`) · ${parts.join(" · ")}\n`);
      return;
    }

    if (Date.now() >= deadline) {
      await turn.emit(`\nStill running in Devin Cloud — send \`/watch\` to keep following. ${devinSessionUrl(sessionId, record)}\n`);
      return;
    }

    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 25)), turn.signal);
  }
}

export async function runDevinTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const apiKey = devinApiKey(env);
  if (!apiKey) {
    throw new Error("Devin Cloud requires DEVIN_API_KEY (or CLOUD_ACP_DEVIN_API_KEY).");
  }

  const trimmed = turn.prompt.trim();

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(devinAttachPattern);
    if (attachMatch) {
      const remoteId = attachMatch[2];
      await turn.remember(remoteId);
      turn.remoteId = remoteId;
      await turn.emit(`Watching Devin Cloud session: ${devinSessionUrl(remoteId)}\n\n`);
      await watchDevinSession(turn, apiKey, env);
      return;
    }
  }

  if (turn.remoteId) {
    if (syncCommandPattern.test(trimmed)) {
      const record = await fetchDevinSession(turn.remoteId, apiKey, env, turn.signal);
      const count = await emitDevinDelta(turn, turn.remoteId, record);
      if (count === 0) {
        await turn.emit(`No new messages from Devin (${record.status_enum || record.status || "unknown"}). ${devinSessionUrl(turn.remoteId, record)}`);
      }
      return;
    }

    const watchMatch = trimmed.match(watchCommandPattern);
    if (watchMatch) {
      const minutes = watchMatch[1] ? Number(watchMatch[1]) : watchMinutesFromEnv(env);
      await watchDevinSession(turn, apiKey, env, { maxMinutes: minutes });
      return;
    }

    await httpJson(`${devinApiBase(env)}/sessions/${encodeURIComponent(turn.remoteId)}/message`, {
      method: "POST",
      headers: devinHeaders(apiKey),
      body: { message: turn.prompt },
      signal: turn.signal,
      label: "Devin API",
    });

    if (env.CLOUD_ACP_WAIT_REPLY === "0") {
      await turn.emit(`Follow-up sent to Devin Cloud. ${devinSessionUrl(turn.remoteId)}`);
      return;
    }
    await watchDevinSession(turn, apiKey, env, { suppressUserPrompt: turn.prompt });
    return;
  }

  const { repo, branch } = await resolveRepoAndBranch(turn.cwd);
  const gitNotice = await checkLocalGitCloudNotice(turn.cwd, "Devin Cloud");
  if (gitNotice) await turn.emit(gitNotice + "\n\n");

  const repoContext = repo ? `Repository: https://github.com/${repo} (branch: ${branch})\n\n` : "";
  const title = sessionNameFromPrompt(turn.prompt) || undefined;
  const maxAcuRaw = turn.session.providerOptions?.maxAcuLimit || env.CLOUD_ACP_DEVIN_MAX_ACU || "";
  const playbookId = turn.session.providerOptions?.playbookId || env.CLOUD_ACP_DEVIN_PLAYBOOK || "";

  const payload: Record<string, unknown> = {
    prompt: `${repoContext}${turn.prompt}`,
    ...(title ? { title } : {}),
    ...(maxAcuRaw && /^\d+$/.test(maxAcuRaw) ? { max_acu_limit: Number(maxAcuRaw) } : {}),
    ...(playbookId && playbookId !== "default" ? { playbook_id: playbookId } : {}),
  };

  const created = await httpJson<DevinSessionRecord>(`${devinApiBase(env)}/sessions`, {
    method: "POST",
    headers: devinHeaders(apiKey),
    body: payload,
    signal: turn.signal,
    label: "Devin API",
  });

  const sessionId = created.session_id;
  if (!sessionId) throw new Error("Devin API did not return a session_id.");

  await turn.remember(sessionId);
  turn.remoteId = sessionId;
  await turn.updateSession?.({
    repo: repo ?? undefined,
    branch,
    title: created.title || title,
    status: (created.status_enum || created.status || "working").toLowerCase(),
    url: devinSessionUrl(sessionId, created),
  });

  await turn.emit(`Started Devin Cloud session · ${devinSessionUrl(sessionId, created)}\n\n`);

  if (env.CLOUD_ACP_WAIT_REPLY === "0") return;
  await watchDevinSession(turn, apiKey, env, { suppressUserPrompt: `${repoContext}${turn.prompt}` });
}

export async function loadDevinSession({ session, sessions, emitUpdate, env, signal }: SessionLoaderContext): Promise<void> {
  if (!session.remoteId) return;
  const apiKey = devinApiKey(env);
  let transcript = await sessions.getTranscript(session.remoteId).catch(() => undefined);

  if (apiKey && env.CLOUD_ACP_LOAD_REFRESH !== "0") {
    try {
      const record = await fetchDevinSession(session.remoteId, apiKey, env, signal);
      const events = normalizeDevinMessages(record.messages ?? []);
      const state = (record.status_enum || record.status || "").toLowerCase();
      transcript = {
        remoteId: session.remoteId,
        repo: session.repo ?? null,
        title: record.title || null,
        branch: session.branch ?? null,
        model: "devin",
        vmSessionId: null,
        lastTimestamp: record.updated_at || new Date().toISOString(),
        turnComplete: TERMINAL_DEVIN_STATES.has(state),
        hasStopMarker: TERMINAL_DEVIN_STATES.has(state),
        status: state || null,
        events,
        fetchedAt: new Date().toISOString(),
      };
      await sessions.saveTranscript(session.remoteId, transcript);
    } catch {
      // Keep cached transcript.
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
      text: `Devin Cloud session: ${session.url || devinSessionUrl(session.remoteId)}`,
    },
  });
}

export async function listDevinSessions(
  options: ListRemoteSessionsOptions = {},
): Promise<RemoteSessionSummary[]> {
  const env = options.env ?? process.env;
  const apiKey = devinApiKey(env);
  if (!apiKey) {
    throw new Error("Devin Cloud requires DEVIN_API_KEY (or CLOUD_ACP_DEVIN_API_KEY) to list sessions.");
  }
  const response = await httpJson<{ sessions?: DevinSessionRecord[] } | DevinSessionRecord[]>(
    `${devinApiBase(env)}/sessions?limit=50`,
    { headers: devinHeaders(apiKey), signal: options.signal, label: "Devin API" },
  );
  const raw = Array.isArray(response) ? response : (Array.isArray(response.sessions) ? response.sessions : []);
  return raw
    .filter((item): item is DevinSessionRecord & { session_id: string } => typeof item.session_id === "string" && Boolean(item.session_id))
    .map((item) => {
      const state = (item.status_enum || item.status || "unknown").toLowerCase();
      return {
        provider: "devin" as const,
        remoteId: item.session_id,
        title: item.title || null,
        status: state,
        url: devinSessionUrl(item.session_id, item),
        prUrl: item.pull_request?.url || null,
        requiresAction: state === "blocked",
        updatedAt: item.updated_at || null,
        createdAt: item.created_at || null,
      };
    });
}

export const devinProvider: CloudProvider = {
  id: "devin",
  title: "Devin Cloud",
  description: "Cognition Devin cloud sessions via official api.devin.ai/v1 REST API",
  accentColor: DEVIN_ACCENT_COLOR,
  run: runDevinTurn,
  loadSession: loadDevinSession,
  buildSessionConfig: buildDevinSessionConfig,
  applyConfigOption: applyDevinConfigOption,
  buildAuthMethods(_clientCapabilities: ClientCapabilities | undefined): AuthMethod[] {
    return [];
  },
  listRemoteSessions: listDevinSessions,
  async checkStatus(env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
    const key = devinApiKey(env);
    if (!key) {
      return {
        provider: "devin",
        displayName: "Devin Cloud",
        configured: false,
        ready: false,
        detail: "not configured (set DEVIN_API_KEY)",
      };
    }
    return {
      provider: "devin",
      displayName: "Devin Cloud",
      configured: true,
      ready: true,
      detail: `API key configured (${devinApiBase(env)})`,
    };
  },
  async t3Registration({ env }) {
    const key = devinApiKey(env);
    if (!key) return null;
    return {
      providerId: "acpRegistry_devin_cloud",
      displayName: "Devin Cloud",
      accentColor: DEVIN_ACCENT_COLOR,
      commandArgs: ["devin"],
      env: [{ name: "DEVIN_API_KEY", value: key, sensitive: true }],
    };
  },
};
