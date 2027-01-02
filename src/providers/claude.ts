import { execFile as execFileCallback } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  AuthMethod,
  ClientCapabilities,
  CreateElicitationResponse,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { decodeImages, deleteRefCommand, shareImages, type SharedImages } from "../claude-images.js";
import {
  createPersistentClaudeRpc,
  getCloudSessionTranscript,
  listCloudSessions,
  type ClaudeCloudRpcClient,
} from "../claude-cloud-client.js";
import {
  claudeLink,
  claudeSessionIdPattern,
  defaultWorkspaceRoots,
  emitTranscriptEvents,
  fetchClaudeTranscript,
  isGitRepoWithOrigin,
  parseRepoSlug,
  readEnclosingOriginSlug,
  readGitOriginSlug,
  summarizeToolTitle,
  toolKindForName,
  type ClaudeTranscript,
  type TranscriptEvent,
} from "../claude-transcript.js";
import {
  QUESTION_INSTRUCTIONS,
  UNATTENDED_MARKER,
  buildQuestionForm,
  findQuestions,
  formatAnswers,
  renderQuestionBlocks,
  type CloudQuestion,
} from "../questions.js";
import {
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_PORT,
  connectRelayClient,
  defaultRelayStateRoot,
  readRelaySecret,
  type RelayClient,
  type RelayEvent,
  type RelayPermissionRequest,
} from "../relay.js";
import type { SessionRecord } from "../sessions.js";
import { discoverCloudSessions } from "../t3-sync.js";
import {
  WorkspaceTrustRequiredError,
  readableTerminalText,
  resolveTrustFolders,
  saveWorkspaceTrust,
  showsTrustPrompt,
} from "../workspace-trust.js";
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
  firstDescriptiveLine,
  isNetworkError,
  parseJson,
  parseNamedEnvOptions,
  probeBinaryVersion,
  requireSuccess,
  retryNetwork,
  runCommandStream,
  runInteractiveLogin,
  sessionNameFromPrompt,
  sleep,
  sleepInterruptible,
  supportsTerminalAuth,
  watchMinutesFromEnv,
} from "./utils.js";

const execFile = promisify(execFileCallback);

export const CLAUDE_ACCENT_COLOR = "#d97757";

const DEFAULT_CLAUDE_MODELS: NamedOption[] = [
  { id: "opus", name: "Claude Opus (Cloud)", description: "Most capable Anthropic model for complex cloud coding tasks" },
  { id: "sonnet", name: "Claude Sonnet (Cloud)", description: "Fast, capable Anthropic model for everyday cloud coding tasks" },
  { id: "haiku", name: "Claude Haiku (Cloud)", description: "Lightweight Anthropic model for quick cloud checks" },
];

const CLAUDE_EFFORT_LEVELS = [
  { value: "low", name: "Low", description: "Fastest responses with light reasoning" },
  { value: "medium", name: "Medium", description: "Balanced reasoning effort" },
  { value: "high", name: "High", description: "Deep reasoning for complex coding tasks" },
  { value: "xhigh", name: "Extra High", description: "Extended deep reasoning for difficult tasks" },
  { value: "max", name: "Max", description: "Maximum reasoning effort" },
  { value: "ultracode", name: "Ultracode", description: "Extra High effort, and Claude can split the work across many agents" },
];

const VALID_EFFORTS = new Set(CLAUDE_EFFORT_LEVELS.map((level) => level.value));

// The launch flag only sets Ultracode's effort. Its keyword turns it on for the first turn, and /effort for later ones.
const ultracodeKeyword = "\n\nultracode";

export function claudeModelOptions(env: NodeJS.ProcessEnv = process.env): NamedOption[] {
  const custom = (env.CLOUD_ACP_CLAUDE_MODELS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry): NamedOption | null => {
      const [id, ...nameParts] = entry.split("=");
      const cleanId = id.trim();
      const name = nameParts.join("=").trim() || cleanId;
      return cleanId ? { id: cleanId, name, description: "Custom Anthropic model for Claude Cloud" } : null;
    })
    .filter((item): item is NamedOption => item !== null);
  const models = custom.length > 0 ? custom : DEFAULT_CLAUDE_MODELS;
  const seen = new Set(models.map((m) => m.id));
  const configured = env.CLOUD_ACP_CLAUDE_MODEL?.trim();
  if (configured && configured !== "default" && !seen.has(configured)) {
    return [{ id: configured, name: configured, description: "Configured Anthropic model for Claude Cloud" }, ...models];
  }
  return models;
}

export function claudeEnvironmentOptions(env: NodeJS.ProcessEnv = process.env): NamedOption[] {
  return parseNamedEnvOptions(
    env.CLOUD_ACP_CLAUDE_ENVS,
    env.CLOUD_ACP_CLAUDE_ENV,
    "Claude Cloud environment (--environment)",
  );
}

export function buildClaudeSessionConfig(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  const models = claudeModelOptions(env);
  const defaultModel = (env.CLOUD_ACP_CLAUDE_MODEL && env.CLOUD_ACP_CLAUDE_MODEL !== "default")
    ? env.CLOUD_ACP_CLAUDE_MODEL.trim()
    : models[0].id;
  const currentModel = (session?.selectedModel && session.selectedModel !== "default")
    ? session.selectedModel
    : defaultModel;
  const defaultEffort = VALID_EFFORTS.has(env.CLOUD_ACP_CLAUDE_EFFORT || "")
    ? env.CLOUD_ACP_CLAUDE_EFFORT!
    : "high";
  const currentEffort = VALID_EFFORTS.has(session?.selectedEffort || "")
    ? session!.selectedEffort!
    : defaultEffort;

  const configOptions: SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      description: "Anthropic model used for Claude Cloud sessions",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: models.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
    },
    {
      id: "thought_level",
      name: "Effort",
      description: "Reasoning effort passed to Claude Cloud (--effort)",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: CLAUDE_EFFORT_LEVELS,
    },
  ];

  const environments = claudeEnvironmentOptions(env);
  if (environments.length > 0) {
    const defaultEnv = env.CLOUD_ACP_CLAUDE_ENV?.trim() || "default";
    const currentEnv = session?.selectedEnvironment || defaultEnv;
    configOptions.push({
      id: "environment",
      name: "Environment",
      description: "Claude Cloud environment (--environment)",
      type: "select",
      currentValue: currentEnv,
      options: [
        { value: "default", name: "Default (Account default)", description: "Use your default Claude Cloud environment" },
        ...environments.map((e) => ({ value: e.id, name: e.name, description: e.description })),
      ],
    });
  }

  return { configOptions };
}

function pickedSettings(session: Partial<SessionRecord>, env: NodeJS.ProcessEnv): { model?: string; effort?: string } {
  return {
    model: session.selectedModel || env.CLOUD_ACP_CLAUDE_MODEL || undefined,
    effort: session.selectedEffort || env.CLOUD_ACP_CLAUDE_EFFORT || undefined,
  };
}

/** A session started elsewhere, or by 0.6.0, keeps its settings until the next pick here. */
function recordSettingsBaseline(session: Partial<SessionRecord>, env: NodeJS.ProcessEnv): void {
  const { model, effort } = pickedSettings(session, env);
  session.appliedModel ??= model ?? "default";
  session.appliedEffort ??= effort ?? "default";
}

export function applyClaudeConfigOption(
  session: Partial<SessionRecord>,
  configId: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { configOptions: SessionConfigOption[] } {
  if (session.remoteId) recordSettingsBaseline(session, env);
  if (configId === "model") {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("Expected a non-empty model value");
    }
    const clean = value.trim();
    if (clean === "default") {
      delete session.selectedModel;
      return buildClaudeSessionConfig(session, env);
    }
    const allowed = new Set(claudeModelOptions(env).map((m) => m.id));
    if (!allowed.has(clean) && !/^claude-[a-z0-9.-]+$/i.test(clean)) {
      throw new Error(`Unsupported Claude Cloud model: ${clean}`);
    }
    session.selectedModel = clean;
    return buildClaudeSessionConfig(session, env);
  }
  if (configId === "thought_level" || configId === "effort" || configId === "thinking") {
    if (typeof value !== "string" || !VALID_EFFORTS.has(value.trim())) {
      throw new Error(`Unsupported Claude Cloud effort level: ${String(value)}`);
    }
    session.selectedEffort = value.trim();
    return buildClaudeSessionConfig(session, env);
  }
  if (configId === "environment") {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("Expected a non-empty environment value");
    }
    const clean = value.trim();
    if (clean === "default") delete session.selectedEnvironment;
    else session.selectedEnvironment = clean;
    return buildClaudeSessionConfig(session, env);
  }
  throw new Error(`Unknown Claude Cloud config option: ${configId}`);
}

const claudeSessionIdInOutput = /(?:https:\/\/claude\.ai\/code\/|Session ID:\s*|--teleport\s+)((?:session|cse)_[A-Za-z0-9]+)\b/;
const attachCommandPattern = /^(?:\/?(attach|watch)(?:\s+--watch)?\s+)?(?:https:\/\/claude\.ai\/code\/)?((?:session|cse)_[A-Za-z0-9]+)(?:\?\S*)?(\s+--unattended)?$/i;
const syncCommandPattern = /^\/?(?:sync|refresh)$/i;
const watchCommandPattern = /^\/?watch(?:\s+(\d+(?:\.\d+)?))?$/i;

function formatCloudHeader(remoteId: string, transcript: ClaudeTranscript, verb: string): string {
  const parts = [`${verb} ${claudeLink(remoteId)}`];
  if (transcript?.branch) parts.push(`Branch: \`${transcript.branch}\``);
  if (transcript?.model) parts.push(`Model: \`${transcript.model}\``);
  return parts.join(" · ") + "\n\n";
}

const MAX_TRACKED_EVENT_KEYS = 5_000;

function computeEventDelta(
  events: TranscriptEvent[],
  session: SessionRecord,
  resetCursor: boolean,
): { delta: TranscriptEvent[]; nextKeys: string[] } {
  if (resetCursor) {
    return {
      delta: events,
      nextKeys: events.map((event) => event.key).slice(-MAX_TRACKED_EVENT_KEYS),
    };
  }
  if (Array.isArray(session.syncedEventKeys)) {
    const seen = new Set(session.syncedEventKeys);
    const delta = events.filter((event) => !seen.has(event.key));
    const merged = [...session.syncedEventKeys];
    for (const event of delta) {
      merged.push(event.key);
    }
    return {
      delta,
      nextKeys: merged.slice(-MAX_TRACKED_EVENT_KEYS),
    };
  }
  const syncedBefore = session.syncedEventCount ?? 0;
  const delta = events.slice(syncedBefore);
  return {
    delta,
    nextKeys: events.map((event) => event.key).slice(-MAX_TRACKED_EVENT_KEYS),
  };
}

function summarizeHookToolResponse(response: unknown, errorText: string | null): string {
  if (typeof errorText === "string" && errorText.trim()) return errorText.trim().slice(0, 8000);
  if (typeof response === "string") return response.trim().slice(0, 8000);
  if (response && typeof response === "object") {
    const obj = response as Record<string, unknown>;
    if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
      const combined = [obj.stdout, obj.stderr].filter((v): v is string => typeof v === "string" && Boolean(v)).join("\n").trim();
      if (combined) return combined.slice(0, 8000);
    }
    if (typeof obj.text === "string" && obj.text.trim()) {
      return obj.text.trim().slice(0, 8000);
    }
    try {
      return JSON.stringify(response).slice(0, 4000);
    } catch {
      return "";
    }
  }
  return "";
}

async function openRelaySubscription(
  turn: ProviderTurn,
  env: NodeJS.ProcessEnv,
  handlers: {
    onEvent: (event: RelayEvent) => Promise<void>;
    onPermissionRequest: (req: RelayPermissionRequest) => Promise<void>;
  },
): Promise<RelayClient | null> {
  if (env.CLOUD_ACP_DISABLE_RELAY === "1") return null;
  const stateRoot = defaultRelayStateRoot(env);
  const secret = await readRelaySecret(stateRoot, env);
  if (!secret) return null;
  const port = Number(env.CLOUD_ACP_RELAY_PORT || DEFAULT_RELAY_PORT);
  const relayUrl = env.CLOUD_ACP_RELAY_URL || `http://${DEFAULT_RELAY_HOST}:${port}`;
  const repo = turn.session.repo || (await readGitOriginSlug(turn.cwd).catch(() => null));
  return connectRelayClient({
    relayUrl,
    secret,
    match: {
      repo: repo || undefined,
      branch: turn.session.branch || undefined,
      vmSessionId: turn.session.vmSessionId || undefined,
      remoteId: turn.remoteId || undefined,
    },
    onEvent: handlers.onEvent,
    onPermissionRequest: handlers.onPermissionRequest,
    signal: turn.signal,
  });
}

interface TranscriptSaveSnapshot {
  signature: string;
}

function transcriptSnapshotSignature(transcript: ClaudeTranscript): string {
  return JSON.stringify([
    transcript.events.length,
    transcript.events.at(-1)?.key ?? null,
    transcript.repo ?? null,
    transcript.branch ?? null,
    transcript.vmSessionId ?? null,
    transcript.title ?? null,
    transcript.status ?? null,
    transcript.workerStatus ?? null,
    Boolean(transcript.requiresAction),
    transcript.turnComplete,
    transcript.hasStopMarker,
  ]);
}

function computeWatchWaitMs({
  basePollMs,
  hookPollMs,
  hooksLive,
  quietPolls,
  consecutiveErrors,
  remainingMs,
}: {
  basePollMs: number;
  hookPollMs: number;
  hooksLive: boolean;
  quietPolls: number;
  consecutiveErrors: number;
  remainingMs: number;
}): number {
  const maxRemaining = Math.max(remainingMs, 0);
  if (maxRemaining === 0) return 0;

  let rawMs: number;
  if (consecutiveErrors > 0) {
    const cap = basePollMs < 1_000 ? basePollMs * 4 : Math.max(basePollMs * 4, 60_000);
    rawMs = Math.min(basePollMs * Math.pow(2, Math.min(consecutiveErrors - 1, 4)), cap);
  } else if (hooksLive) {
    rawMs = hookPollMs;
  } else if (quietPolls < 3) {
    rawMs = basePollMs;
  } else if (quietPolls < 6) {
    rawMs = Math.round(basePollMs * 1.5);
  } else if (quietPolls < 10) {
    rawMs = basePollMs * 2;
  } else {
    const quietCap = basePollMs < 1_000
      ? basePollMs * 3
      : Math.min(Math.max(basePollMs * 3, 60_000), hookPollMs);
    rawMs = quietCap;
  }

  const jittered = rawMs >= 200
    ? Math.round(rawMs * (0.85 + Math.random() * 0.30))
    : rawMs;
  return Math.min(Math.max(jittered, 50), maxRemaining);
}

const MAX_ESTABLISHED_CONSECUTIVE_ERRORS = 12;
const ESTABLISHED_ERROR_GRACE_MS = 30 * 60_000;
const UNATTENDED_NOTE =
  `(${UNATTENDED_MARKER} Nobody can answer the question tool, a plan or an approval prompt here, and one of those stops the session. ` +
  "Do not use the question tool, enter plan mode or request more repositories. Make small choices yourself and say what you chose. " +
  `${QUESTION_INSTRUCTIONS})`;

function describeHeldRequest(transcript: ClaudeTranscript): { label: string; detail: string } {
  const asked = transcript.needsAction?.match(/^Approve or deny (.+)$/)?.[1] ?? null;
  const answered = new Set(transcript.events.flatMap((event) => event.kind === "tool_result" ? [event.toolCallId] : []));
  const open = transcript.events.filter(
    (event): event is Extract<TranscriptEvent, { kind: "tool_call" }> => event.kind === "tool_call" && !answered.has(event.toolCallId),
  );
  const call = open.findLast((event) => event.name === asked) ?? open.at(-1);
  return {
    label: asked ?? call?.name ?? transcript.needsAction ?? "an unnamed request",
    detail: call ? `\n\n\`\`\`json\n${JSON.stringify(call.input, null, 2).slice(0, 4_000)}\n\`\`\`` : "",
  };
}

async function fetchAndEmitDelta(
  turn: ProviderTurn,
  env: NodeJS.ProcessEnv,
  {
    resetCursor = false,
    headerVerb = null,
    emitEmptyNote = false,
    suppressUserPrompt,
    skipToolCallIds,
    skipToolResultIds,
    rpc,
    lastSnapshot = null,
  }: {
    resetCursor?: boolean;
    headerVerb?: string | null;
    emitEmptyNote?: boolean;
    suppressUserPrompt?: string;
    skipToolCallIds?: Set<string>;
    skipToolResultIds?: Set<string>;
    rpc?: ClaudeCloudRpcClient;
    lastSnapshot?: TranscriptSaveSnapshot | null;
  } = {},
): Promise<{ transcript: ClaudeTranscript; delta: TranscriptEvent[]; snapshot: TranscriptSaveSnapshot }> {
  const remoteId = turn.remoteId!;
  const binary = env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const transcript = await fetchClaudeTranscript({
    remoteId,
    cwd: turn.cwd,
    claudeBin: binary,
    claudeConfigDir: env.CLAUDE_CONFIG_DIR,
    mediaDir: turn.mediaDir,
    env,
    signal: turn.signal,
    rpc,
  });

  const { delta, nextKeys } = computeEventDelta(transcript.events, turn.session, resetCursor);
  const snapshot: TranscriptSaveSnapshot = { signature: transcriptSnapshotSignature(transcript) };
  const unchanged = delta.length === 0 && lastSnapshot !== null && lastSnapshot.signature === snapshot.signature;

  if (!unchanged) {
    await turn.saveTranscript?.(remoteId, transcript);
  }

  if (headerVerb) {
    await turn.emit(formatCloudHeader(remoteId, transcript, headerVerb));
  }
  if (delta.length > 0) {
    await emitTranscriptEvents(delta, turn.emitUpdate, {
      mode: "prompt",
      suppressUserPrompt,
      fullPrompt: env.CLOUD_ACP_FULL_PROMPT === "1",
      allEvents: transcript.events,
      skipToolCallIds,
      skipToolResultIds,
    });
  } else if (emitEmptyNote) {
    await turn.emit(`No new events in Claude Cloud yet. ${claudeLink(remoteId)}`);
  }

  if (!unchanged) {
    await turn.updateSession?.({
      repo: transcript.repo ?? turn.session.repo,
      branch: transcript.branch ?? turn.session.branch,
      vmSessionId: transcript.vmSessionId ?? turn.session.vmSessionId,
      title: turn.session.title || transcript.title,
      syncedEventCount: transcript.events.length,
      syncedEventKeys: nextKeys,
      lastSyncedAt: transcript.fetchedAt,
    });
  }
  return { transcript, delta, snapshot };
}

interface WatchOptions {
  requireNewEvent?: boolean;
  maxMinutes?: number;
  sessionKnown?: boolean;
  headerVerb?: string | null;
  resetCursor?: boolean;
  suppressUserPrompt?: string;
}

const settingCommandPattern = /^\/(?:model|effort)(?=\s|$)/;

/** Picks reach the session as commands of their own, so their output is not the reply to the prompt. */
function isSettingCommand(event: TranscriptEvent, prompt = ""): boolean {
  if (event.kind === "user") return settingCommandPattern.test(event.text) && event.text !== prompt.trim();
  return event.kind === "assistant" && settingCommandPattern.test(event.command ?? "") &&
    event.command !== prompt.trim().match(settingCommandPattern)?.[0];
}

interface WatchOutcome {
  settled: boolean;
  transcript?: ClaudeTranscript;
  finalMessage?: string;
}

function openQuestions({ transcript, finalMessage }: WatchOutcome): CloudQuestion[] | null {
  if (finalMessage) return findQuestions(finalMessage);
  for (const event of transcript?.events.toReversed() ?? []) {
    if (event.kind === "user" || event.kind === "tool_call") return null;
    const questions = event.kind === "assistant" ? findQuestions(event.text) : null;
    if (questions) return questions;
  }
  return null;
}

async function askQuestions(turn: ProviderTurn, questions: CloudQuestion[]): Promise<string | null> {
  if (!turn.requestForm) return null;
  const response = await turn.requestForm("The cloud session has a question.", buildQuestionForm(questions)).catch(() => null);
  turn.signal.throwIfAborted();
  return response?.action === "accept"
    ? formatAnswers(questions, (response as Extract<CreateElicitationResponse, { action: "accept" }>).content)
    : null;
}

async function watchAndAnswer(
  turn: ProviderTurn,
  env: NodeJS.ProcessEnv,
  options: WatchOptions,
): Promise<WatchOutcome & { awaitingAnswer: boolean }> {
  let outcome = await watchClaudeUntilDone(turn, env, options);
  while (outcome.settled) {
    const questions = openQuestions(outcome);
    if (!questions) break;
    const answer = await askQuestions(turn, questions);
    if (!answer) {
      await turn.emit("\n\n*The cloud session is waiting for this answer. Reply here and it continues.*\n");
      return { ...outcome, awaitingAnswer: true };
    }
    await turn.emit(`\n\n${answer}\n\n`);
    await applyChangedSettings(turn, env);
    await sendCloudMessage(turn, env, answer);
    await sleep(followUpDelayMs(env), turn.signal);
    outcome = await watchClaudeUntilDone(turn, env, {
      requireNewEvent: true,
      sessionKnown: true,
      maxMinutes: options.maxMinutes,
      suppressUserPrompt: answer,
    });
  }
  return { ...outcome, awaitingAnswer: false };
}

async function watchClaudeUntilDone(
  turn: ProviderTurn,
  env: NodeJS.ProcessEnv,
  {
    requireNewEvent = false,
    maxMinutes = watchMinutesFromEnv(env),
    sessionKnown = false,
    headerVerb = null,
    resetCursor = false,
    suppressUserPrompt,
  }: WatchOptions = {},
): Promise<WatchOutcome> {
  const remoteId = turn.remoteId!;
  const basePollMs = Math.max(Number(env.CLOUD_ACP_POLL_MS || 20_000), 50);
  const hookPollMs = Math.max(Number(env.CLOUD_ACP_HOOK_POLL_MS || 60_000), basePollMs);
  const deadline = Date.now() + Math.max(maxMinutes, 0.05) * 60_000;
  let emittedHeader = !headerVerb;
  let stableCompletePolls = 0;
  let consecutiveErrors = 0;
  let quietPolls = 0;
  let warnedTransientErrors = false;
  let promptSuppressed = false;
  let sawNewEvent = !requireNewEvent;
  let firstPoll = true;
  let lastSnapshot: TranscriptSaveSnapshot | null = null;

  const persistentRpc = createPersistentClaudeRpc({
    claudeBin: env.CLOUD_ACP_CLAUDE_BIN || "claude",
    claudeConfigDir: env.CLAUDE_CONFIG_DIR,
    env,
  });

  const hookEmittedCalls = new Set<string>();
  const hookCompletedCalls = new Set<string>();
  let lastHookEventAt = 0;
  const stopHookState: { event: RelayEvent | null } = { event: null };
  let activeSleep: { promise: Promise<void>; wake: () => void } | null = null;
  let activePermissionCount = 0;
  let notifiedRequiresAction = false;
  let heldPolls = 0;
  let lastSuccessAt = Date.now();

  const relay = await openRelaySubscription(turn, env, {
    onEvent: async (event) => {
      if (turn.signal.aborted) return;
      lastHookEventAt = Date.now();
      sawNewEvent = true;
      quietPolls = 0;

      if (event.vmSessionId && event.vmSessionId !== turn.session.vmSessionId) {
        await turn.updateSession?.({
          vmSessionId: event.vmSessionId,
          repo: event.repo ?? turn.session.repo,
          branch: event.branch ?? turn.session.branch,
        });
        await relay?.updateMatch({
          vmSessionId: event.vmSessionId,
          repo: event.repo ?? turn.session.repo,
          branch: event.branch ?? turn.session.branch,
        });
      }

      if (event.hookEvent === "PreToolUse" && event.toolUseId && event.toolName) {
        if (!hookEmittedCalls.has(event.toolUseId)) {
          hookEmittedCalls.add(event.toolUseId);
          await turn.emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: event.toolUseId,
            title: summarizeToolTitle(event.toolName, event.toolInput),
            name: event.toolName,
            kind: toolKindForName(event.toolName),
            status: "in_progress",
            rawInput: event.toolInput ?? {},
          });
        }
      } else if ((event.hookEvent === "PostToolUse" || event.hookEvent === "PostToolUseFailure") && event.toolUseId) {
        hookCompletedCalls.add(event.toolUseId);
        const text = summarizeHookToolResponse(event.toolResponse, event.toolError);
        await turn.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolUseId,
          status: event.hookEvent === "PostToolUseFailure" ? "failed" : "completed",
          content: text ? [{ type: "content", content: { type: "text", text } }] : [],
        });
      } else if (event.hookEvent === "UserPromptSubmit" && event.prompt) {
        await turn.emit(`**Cloud message:**\n> ${event.prompt.split(/\r?\n/)[0].slice(0, 240)}\n\n`);
      } else if (event.hookEvent === "Notification" && event.message) {
        const prefix = event.title ? `${event.title}: ` : "";
        await turn.emit(`*Cloud notice:* ${prefix}${event.message}\n\n`);
      } else if (event.hookEvent === "Stop") {
        stopHookState.event = event;
        activeSleep?.wake();
      }
    },
    onPermissionRequest: async (req) => {
      if (turn.signal.aborted) return;
      lastHookEventAt = Date.now();
      sawNewEvent = true;
      quietPolls = 0;

      if (!turn.requestPermission) {
        await relay?.decide(req.requestId, "fallback");
        return;
      }

      activePermissionCount += 1;
      try {
        const toolCallId = req.toolUseId || `perm_${req.requestId}`;
        const toolName = req.toolName || "Tool";
        const toolInput = req.toolInput ?? {};
        if (!hookEmittedCalls.has(toolCallId)) {
          hookEmittedCalls.add(toolCallId);
          await turn.emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId,
            title: summarizeToolTitle(toolName, toolInput),
            name: toolName,
            kind: toolKindForName(toolName),
            status: "pending",
            rawInput: toolInput,
          });
        }

        const response = await turn.requestPermission({
          toolCall: {
            toolCallId,
            title: summarizeToolTitle(toolName, toolInput),
            name: toolName,
            kind: toolKindForName(toolName),
            status: "pending",
            rawInput: toolInput,
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        });

        const outcome = response?.outcome;
        if (outcome?.outcome === "selected" && outcome.optionId === "allow_once") {
          await relay?.decide(req.requestId, "allow");
        } else if (outcome?.outcome === "selected" && outcome.optionId === "allow_always") {
          await relay?.decide(req.requestId, "allow", {
            updatedPermissions: req.permissionSuggestions ?? undefined,
          });
        } else if (outcome?.outcome === "selected" && outcome.optionId === "reject_once") {
          await relay?.decide(req.requestId, "deny", { message: "Denied by user in ACP client." });
        } else {
          await relay?.decide(req.requestId, "fallback");
        }
      } catch {
        await relay?.decide(req.requestId, "fallback");
      } finally {
        activePermissionCount = Math.max(0, activePermissionCount - 1);
      }
    },
  });

  try {
    while (true) {
      turn.signal.throwIfAborted();
      const stoppedBeforePoll = Boolean(stopHookState.event);
      try {
        const { transcript, delta, snapshot } = await fetchAndEmitDelta(turn, env, {
          resetCursor: firstPoll && resetCursor,
          headerVerb: emittedHeader ? null : headerVerb,
          emitEmptyNote: false,
          suppressUserPrompt: promptSuppressed ? undefined : suppressUserPrompt,
          skipToolCallIds: hookEmittedCalls,
          skipToolResultIds: hookCompletedCalls,
          rpc: persistentRpc,
          lastSnapshot,
        });
        lastSnapshot = snapshot;
        firstPoll = false;
        emittedHeader = true;
        consecutiveErrors = 0;
        lastSuccessAt = Date.now();
        warnedTransientErrors = false;
        const isReply = (event: TranscriptEvent): boolean => !isSettingCommand(event, suppressUserPrompt);
        if (delta.some(isReply)) sawNewEvent = true;
        quietPolls = delta.length > 0 ? 0 : quietPolls + 1;
        if (delta.some((event) => event.kind === "user" && isReply(event))) promptSuppressed = true;

        if (relay && (transcript.vmSessionId || transcript.branch || transcript.repo)) {
          await relay.updateMatch({
            vmSessionId: transcript.vmSessionId ?? turn.session.vmSessionId,
            repo: transcript.repo ?? turn.session.repo,
            branch: transcript.branch ?? turn.session.branch,
          });
        }

        const unattended = turn.session.unattended ||
          transcript.events.some((event) => event.kind === "user" && event.text.includes(UNATTENDED_MARKER));
        if (transcript.requiresAction && activePermissionCount === 0) {
          heldPolls += 1;
          const request = describeHeldRequest(transcript);
          // One poll of grace lets a hook-delivered approval card or an answer in flight land first.
          if (unattended && heldPolls >= 2) {
            await turn.emit(
              `\n**Not finished: the cloud session is held on a request for ${request.label}.** ` +
              "Claude Cloud accepts the answer only on its own page, and a message sent here waits behind the request. " +
              "Work it has not pushed is only in that session. If the request can be avoided, start a new session " +
              "that already has what this one asked for. " +
              `Otherwise answer it at ${claudeLink(remoteId)}, then send \`/watch\` here.${request.detail}\n`,
            );
            return { settled: false, transcript };
          }
          if (!unattended && !notifiedRequiresAction) {
            notifiedRequiresAction = true;
            await turn.emit(
              `\n*Claude Cloud is waiting for approval or input (${request.label}) — open ${claudeLink(remoteId)} to respond.*\n\n`,
            );
          }
        } else {
          heldPolls = 0;
          if (!transcript.requiresAction) notifiedRequiresAction = false;
        }

        const hasEnoughEvents = sawNewEvent && (transcript.events.length > 0 || stoppedBeforePoll);
        // The service can report the session idle before it has picked up the message just sent.
        const messageUnread = requireNewEvent && transcript.events.findLast(isReply)?.kind === "user" && quietPolls < 3;
        const readyToFinish = hasEnoughEvents && !messageUnread && (transcript.turnComplete || stoppedBeforePoll) && activePermissionCount === 0;

        if (stoppedBeforePoll && activePermissionCount === 0) {
          const emittedAssistant = delta.some((e) => e.kind === "assistant");
          const lastMessage = stopHookState.event?.lastAssistantMessage;
          if (!emittedAssistant && !transcript.turnComplete && lastMessage) {
            await turn.emit(renderQuestionBlocks(lastMessage) + "\n");
          }
          return { settled: true, transcript, finalMessage: lastMessage ?? undefined };
        }
        if (readyToFinish && (transcript.hasStopMarker || (delta.length === 0 && stableCompletePolls >= 1))) {
          return { settled: true, transcript };
        }
        if (readyToFinish) {
          stableCompletePolls = delta.length === 0 ? stableCompletePolls + 1 : 0;
          if (transcript.hasStopMarker) return { settled: true, transcript };
        } else {
          stableCompletePolls = 0;
        }
      } catch (error) {
        if (turn.signal.aborted) throw error;
        if (stoppedBeforePoll && stopHookState.event?.lastAssistantMessage) {
          const lastMessage = stopHookState.event.lastAssistantMessage;
          await turn.emit(renderQuestionBlocks(lastMessage) + "\n");
          return { settled: true, finalMessage: lastMessage };
        }
        consecutiveErrors += 1;
        if (firstPoll && !sessionKnown) {
          // Newly created cloud VMs can take a few seconds before RPC/teleport sees them.
          if (consecutiveErrors >= 3 || Date.now() >= deadline) throw error;
        } else {
          if (Date.now() >= deadline) {
            await turn.emit(`\nStill running in Claude Cloud — send \`/watch\` to keep following. ${claudeLink(remoteId)}`);
            return { settled: false };
          }
          if (
            consecutiveErrors >= MAX_ESTABLISHED_CONSECUTIVE_ERRORS &&
            Date.now() - lastSuccessAt >= ESTABLISHED_ERROR_GRACE_MS
          ) throw error;
          if (consecutiveErrors === 3 && !warnedTransientErrors) {
            warnedTransientErrors = true;
            const detail = error instanceof Error ? error.message : String(error);
            await turn.emit(`\n*Temporary sync issue (${detail}) — retrying in the background…*\n`);
          }
        }
      }

      if (Date.now() >= deadline) {
        await turn.emit(`\nStill running in Claude Cloud — send \`/watch\` to keep following. ${claudeLink(remoteId)}`);
        return { settled: false };
      }

      const hooksLive = lastHookEventAt > 0 && Date.now() - lastHookEventAt < 120_000;
      const waitMs = computeWatchWaitMs({
        basePollMs,
        hookPollMs,
        hooksLive,
        quietPolls,
        consecutiveErrors,
        remainingMs: deadline - Date.now(),
      });
      activeSleep = sleepInterruptible(waitMs, turn.signal);
      await activeSleep.promise;
      activeSleep = null;
    }
  } finally {
    await Promise.allSettled([relay?.close(), persistentRpc.close()]);
  }
}

function shellQuote(value: string): string {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function extractPullRequestUrl(transcript: ClaudeTranscript | undefined): string | null {
  if (!Array.isArray(transcript?.events)) return null;
  const pattern = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/;
  for (let i = transcript.events.length - 1; i >= 0; i -= 1) {
    const event = transcript.events[i];
    if (event.kind !== "assistant" && event.kind !== "tool_result") continue;
    const text = event.kind === "assistant" ? event.text : event.output;
    const match = typeof text === "string" ? text.match(pattern) : null;
    if (match) return match[0];
  }
  return null;
}

function launchCloudPtyCommand(
  binary: string,
  prompt: string,
  { model, effort, environment, permissionMode, name }: {
    model?: string;
    effort?: string;
    environment?: string;
    permissionMode?: string;
    name?: string | null;
  } = {},
): { command: string; args: string[] } {
  const taskArg = "Task:\n" + prompt;
  const extra: string[] = [];
  if (model && model !== "default") extra.push("--model", model);
  if (effort && VALID_EFFORTS.has(effort)) extra.push("--effort", effort === "ultracode" ? "xhigh" : effort);
  if (environment && environment !== "default") extra.push("--environment", environment);
  if (permissionMode && permissionMode !== "default") extra.push("--permission-mode", permissionMode);
  if (name) extra.push("-n", name);
  if (process.platform === "darwin") {
    return { command: "/usr/bin/script", args: ["-q", "/dev/null", binary, "--cloud", taskArg, ...extra] };
  }
  if (process.platform === "linux") {
    const quotedExtra = extra.map((arg) => shellQuote(arg)).join(" ");
    const suffix = quotedExtra ? ` ${quotedExtra}` : "";
    return { command: "script", args: ["-qec", `${shellQuote(binary)} --cloud ${shellQuote(taskArg)}${suffix}`, "/dev/null"] };
  }
  throw new Error("Starting Claude Cloud sessions requires macOS or Linux in this version");
}

function branchSlugFromPrompt(prompt: string): string {
  const slug = firstDescriptiveLine(prompt)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/, "");
  const suffix = randomBytes(2).toString("hex");
  return slug ? `claude/acp-${slug}-${suffix}` : `claude/acp-${randomBytes(4).toString("hex")}`;
}

interface IsolatedWorktree {
  repo: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  worktreeDir: string;
  cleanup: (options?: { deleteRemote?: boolean }) => Promise<void>;
}

// Creating an isolated pushed branch in a disposable worktree lets parallel cloud sessions
// start cleanly from origin without colliding or touching the user's local checkout.
async function prepareIsolatedCloudWorktree(
  cwd: string,
  prompt: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<IsolatedWorktree | null> {
  if (env.CLOUD_ACP_AUTO_BRANCH !== "1") return null;
  const repo = await readGitOriginSlug(cwd).catch(() => null);
  if (!repo) return null;

  const retries = { signal, budgetMs: launchBudgetMs(env) };
  const remoteHead = await retryNetwork(
    () => execFile("git", ["-C", cwd, "ls-remote", "--symref", "origin", "HEAD"], { timeout: 30_000 }),
    retries,
  ).catch(rethrowNetworkError);
  if (!remoteHead) return null;
  const symref = remoteHead.stdout.match(/ref: refs\/heads\/([^\t\r\n]+)\tHEAD/)?.[1] || "main";

  const currentBranch = await execFile("git", ["-C", cwd, "branch", "--show-current"], { timeout: 15_000 })
    .then((r) => r.stdout.trim())
    .catch(() => "");
  let baseRef = symref;
  if (currentBranch && currentBranch !== symref) {
    const remoteBranch = await retryNetwork(
      () => execFile("git", ["-C", cwd, "ls-remote", "--heads", "origin", currentBranch], { timeout: 30_000 }),
      retries,
    ).catch(rethrowNetworkError);
    if (remoteBranch?.stdout.trim()) baseRef = currentBranch;
  }

  const branch = branchSlugFromPrompt(prompt);
  const workDir = await mkdtemp(join(tmpdir(), "cloud-acp-launch-"));
  const worktreeDir = join(workDir, "repo");
  let worktreeAdded = false;
  let branchPushed = false;

  const cleanup = async ({ deleteRemote = false }: { deleteRemote?: boolean } = {}): Promise<void> => {
    if (deleteRemote && branchPushed) {
      await execFile("git", ["-C", cwd, "push", "-q", "--no-verify", "origin", "--delete", branch], { timeout: 15_000 }).catch(() => {});
    }
    if (worktreeAdded) {
      await execFile("git", ["-C", cwd, "worktree", "remove", "--force", worktreeDir], { timeout: 15_000 }).catch(() => {});
      await execFile("git", ["-C", cwd, "branch", "-q", "-D", branch], { timeout: 5_000 }).catch(() => {});
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    await retryNetwork(() => execFile("git", ["-C", cwd, "fetch", "-q", "origin", baseRef], { timeout: 60_000 }), retries);
    const base = await execFile("git", ["-C", cwd, "rev-parse", "FETCH_HEAD"], { timeout: 15_000 });
    await execFile("git", ["-C", cwd, "worktree", "add", "-q", "--no-track", "-b", branch, worktreeDir, base.stdout.trim()], { timeout: 60_000 });
    worktreeAdded = true;
    branchPushed = true;
    await retryNetwork(
      () => execFile("git", ["-C", worktreeDir, "push", "-q", "--no-verify", "-u", "origin", branch], { timeout: 60_000 }),
      retries,
    );
    return { repo, branch, baseRef, baseSha: base.stdout.trim(), worktreeDir, cleanup };
  } catch (error) {
    await cleanup({ deleteRemote: true });
    if (signal.aborted || isNetworkError(error)) throw error;
    return null;
  }
}

// The service reports a branch name of its own even when the work went to the launch branch or nowhere.
async function pushedBranch(cwd: string, isolated: IsolatedWorktree, reported?: string | null): Promise<string | null> {
  const names = [isolated.branch, reported].filter((name): name is string => Boolean(name));
  const remote = await execFile("git", ["-C", cwd, "ls-remote", "--heads", "origin", ...names.map((name) => `refs/heads/${name}`)], { timeout: 30_000 })
    .catch(() => null);
  if (!remote) return isolated.branch;
  const heads = new Map(remote.stdout.trim().split("\n").map((line) => {
    const [sha, ref = ""] = line.split("\t");
    return [ref.replace("refs/heads/", ""), sha] as const;
  }));
  return names.find((name) => heads.has(name) && heads.get(name) !== isolated.baseSha) ?? null;
}

function launchBudgetMs(env: NodeJS.ProcessEnv): number {
  const minutes = Number(env.CLOUD_ACP_LAUNCH_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 0 && env.CLOUD_ACP_LAUNCH_MINUTES ? minutes : 15) * 60_000;
}

function rethrowNetworkError(error: unknown): null {
  if (isNetworkError(error)) throw error;
  return null;
}

async function findLaunchedSession(
  marker: string,
  startedAt: number,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null> {
  const rpc = createPersistentClaudeRpc({
    claudeBin: env.CLOUD_ACP_CLAUDE_BIN || "claude",
    claudeConfigDir: env.CLAUDE_CONFIG_DIR,
    env,
  });
  const retries = { signal, budgetMs: launchBudgetMs(env) };
  try {
    const recent = (await retryNetwork(() => listCloudSessions({ rpc, env, signal, maxPages: 1 }), retries))
      .filter((session) => session.createdAt && Date.parse(session.createdAt) >= startedAt - 60_000);
    for (const session of recent) {
      const { entries } = await retryNetwork(
        () => getCloudSessionTranscript(session.remoteId, { rpc, env, signal, includeSession: false }),
        retries,
      );
      if (entries.some((entry) => JSON.stringify(entry).includes(marker))) return session.remoteId;
    }
    return null;
  } finally {
    await rpc.close();
  }
}

function followUpDelayMs(env: NodeJS.ProcessEnv): number {
  return Math.min(Math.max(Number(env.CLOUD_ACP_POLL_MS || 20_000), 50), 5_000);
}

async function sendCloudMessage(turn: ProviderTurn, env: NodeJS.ProcessEnv, message: string): Promise<void> {
  await retryNetwork(async () => {
    let response: Record<string, unknown> | undefined;
    const result = await runCommandStream(
      env.CLOUD_ACP_CLAUDE_BIN || "claude",
      ["-p", "--cloud", turn.remoteId!, "--output-format", "json"],
      turn,
      (line) => { response = parseJson(line) ?? response; },
      {
        timeout: 120_000,
        input: message,
        notFoundHint: "Could not find 'claude' on PATH. Install Claude Code or set CLOUD_ACP_CLAUDE_BIN.",
      },
    );
    const errorMsg = typeof response?.error === "string" ? response.error : undefined;
    requireSuccess(result, response?.ok === true && response.session_id === turn.remoteId, errorMsg, "Claude Cloud follow-up");
  }, { signal: turn.signal, budgetMs: launchBudgetMs(env) });
}

/** A running cloud session keeps its model and effort, so a new pick reaches it as a command. */
async function applyChangedSettings(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  recordSettingsBaseline(turn.session, env);
  const { model = "default", effort } = pickedSettings(turn.session, env);
  if (model !== turn.session.appliedModel) {
    await sendCloudMessage(turn, env, `/model ${model}`);
    await turn.updateSession?.({ appliedModel: model });
  }
  if (effort && VALID_EFFORTS.has(effort) && effort !== turn.session.appliedEffort) {
    await sendCloudMessage(turn, env, `/effort ${effort}`);
    await turn.updateSession?.({ appliedEffort: effort });
  }
}

async function requireGitHubCheckout(cwd: string): Promise<void> {
  if (await isGitRepoWithOrigin(cwd)) return;
  const children = await readdir(cwd, { withFileTypes: true }).catch(() => []);
  const checkouts: string[] = [];
  for (const child of children) {
    if (!child.isDirectory()) continue;
    const slug = await readGitOriginSlug(join(cwd, child.name)).catch(() => null);
    if (slug) checkouts.push(`${child.name} (${slug})`);
  }
  const hint = checkouts.length > 0 ? ` Checkouts inside it: ${checkouts.slice(0, 10).join(", ")}.` : "";
  throw new Error(
    `No cloud session was started: ${cwd} is not a GitHub checkout, so the session would have no code to work on.` +
    `${hint} Start it from the project or worktree of the repository it should change.`,
  );
}

async function requestWorkspaceTrust(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const folders = await resolveTrustFolders(turn.cwd);
  const required = new WorkspaceTrustRequiredError(folders.display);
  if (!turn.requestPermission) throw required;

  const toolCall = {
    toolCallId: `trust_${randomUUID()}`,
    title: `Trust folder in Claude Code: ${folders.display}`,
    kind: "other" as const,
    status: "pending" as const,
    rawInput: {
      folder: folders.display,
      reason: "Claude Code requires trusting this folder before starting a cloud session (files in trusted folders can run code without asking).",
    },
  };
  await turn.emitUpdate({ sessionUpdate: "tool_call", ...toolCall });
  let stopWaiting = (): void => {};
  let trusted = false;
  try {
    const stopped = new Promise<null>((resolve) => {
      stopWaiting = () => resolve(null);
      turn.signal.addEventListener("abort", stopWaiting, { once: true });
      if (turn.signal.aborted) stopWaiting();
    });
    // A client without approval cards rejects the request, which counts as no approval.
    const response = await Promise.race([
      turn.requestPermission({
        toolCall,
        options: [
          { optionId: "trust_folder", name: "Trust this folder", kind: "allow_always" },
          { optionId: "cancel", name: "Cancel", kind: "reject_once" },
        ],
      }).catch(() => null),
      stopped,
    ]);
    turn.signal.throwIfAborted();
    if (response?.outcome.outcome !== "selected" || response.outcome.optionId !== "trust_folder") throw required;
    await saveWorkspaceTrust(folders, env);
    trusted = true;
  } finally {
    turn.signal.removeEventListener("abort", stopWaiting);
    await turn.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: toolCall.toolCallId,
      status: trusted ? "completed" : "failed",
    });
  }
}

const slashCommandPattern = /^\/[A-Za-z][\w:-]*(?=\s|$)/;

/** Fails before anything is sent when the images of a turn could not reach its session. */
async function checkTurnImages({ cwd, images = [], prompt, session }: ProviderTurn): Promise<void> {
  const text = prompt.trim();
  if ([attachCommandPattern, syncCommandPattern, watchCommandPattern, slashCommandPattern].some((pattern) => pattern.test(text))) {
    throw new Error(`Images cannot be attached to the command \`${text.slice(0, 80)}\`. Send them with an ordinary message.`);
  }
  decodeImages(images);
  const origin = await readEnclosingOriginSlug(cwd);
  if (!origin) throw new Error(`Images reach the cloud session through the repository's \`origin\`, and ${cwd} is not a GitHub checkout.`);
  const repo = parseRepoSlug(session.repo);
  if (repo && repo !== origin) {
    throw new Error(`This cloud session works on ${repo}, but \`origin\` in ${cwd} is ${origin}. Send the images from a checkout of ${repo}.`);
  }
}

interface ImageDelivery {
  shared?: SharedImages;
  delivered: boolean;
  settled: boolean;
}

async function addImages(turn: ProviderTurn, env: NodeJS.ProcessEnv, delivery: ImageDelivery): Promise<string> {
  if (!turn.images?.length) return turn.prompt;
  delivery.shared = await shareImages(turn.cwd, turn.images, turn.signal, {
    budgetMs: launchBudgetMs(env),
    report: (message) => reportImages(turn, message),
  });
  return `${turn.prompt.trim()}\n\n${delivery.shared.note}`;
}

async function reportImages(turn: ProviderTurn, message: string): Promise<void> {
  // The client may be gone, and that must not hide why the turn ended.
  await Promise.resolve(turn.emit(`\n\n*${message}*\n`)).catch(() => {});
}

/** A watch can also settle on an idle session that has not picked the message up. */
function hasReadMessage({ settled, transcript }: WatchOutcome): boolean {
  return settled && transcript?.events.at(-1)?.kind !== "user";
}

export async function runClaudeTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  if (turn.images?.length) await checkTurnImages(turn);
  const delivery: ImageDelivery = { delivered: false, settled: false };
  try {
    await runTurn(turn, env, delivery);
  } finally {
    const { shared, delivered, settled } = delivery;
    if (shared && (settled || !delivered)) {
      await shared.remove();
    } else if (shared) {
      await reportImages(
        turn,
        "The attached images stay encrypted on `origin`, because the cloud session may not have read them yet. " +
        `Once it has, delete them with \`${deleteRefCommand(shared.ref)}\`.`,
      );
    }
  }
}

async function runTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv, delivery: ImageDelivery): Promise<void> {
  const binary = env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const trimmed = turn.prompt.trim();

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(attachCommandPattern);
    if (attachMatch) {
      const verb = (attachMatch[1] || "attach").toLowerCase();
      const forceWatch = verb === "watch" || /--watch/i.test(trimmed);
      const remoteId = attachMatch[2];
      recordSettingsBaseline(turn.session, env);
      await turn.remember(remoteId);
      turn.remoteId = remoteId;
      if (attachMatch[3]) await turn.updateSession?.({ unattended: true });

      if (forceWatch) {
        await watchAndAnswer(turn, env, {
          requireNewEvent: false,
          resetCursor: true,
          headerVerb: "Watching Claude Cloud session:",
        });
        return;
      }

      const { transcript } = await fetchAndEmitDelta(turn, env, {
        resetCursor: true,
        headerVerb: "Attached to Claude Cloud session:",
        emitEmptyNote: false,
      });
      if (!transcript.turnComplete && env.CLOUD_ACP_WAIT_REPLY !== "0") {
        await watchAndAnswer(turn, env, {
          requireNewEvent: false,
          resetCursor: false,
        });
      }
      return;
    }
  }

  if (turn.remoteId) {
    if (!claudeSessionIdPattern.test(turn.remoteId)) throw new Error("Invalid Claude Cloud session ID");

    if (syncCommandPattern.test(trimmed)) {
      await fetchAndEmitDelta(turn, env, { resetCursor: false, emitEmptyNote: true });
      return;
    }

    const watchMatch = trimmed.match(watchCommandPattern);
    if (watchMatch) {
      const minutes = watchMatch[1] ? Number(watchMatch[1]) : watchMinutesFromEnv(env);
      await watchAndAnswer(turn, env, {
        requireNewEvent: false,
        maxMinutes: minutes,
      });
      return;
    }

    await applyChangedSettings(turn, env);
    const message = await addImages(turn, env, delivery);
    await sendCloudMessage(turn, env, message);
    delivery.delivered = true;

    const canPoll = env.CLOUD_ACP_WAIT_REPLY !== "0" && (await isGitRepoWithOrigin(turn.cwd));
    if (!canPoll) {
      await turn.emit("Follow-up queued in Claude Cloud. " + claudeLink(turn.remoteId));
      return;
    }

    await sleep(followUpDelayMs(env), turn.signal);
    delivery.settled = hasReadMessage(await watchAndAnswer(turn, env, {
      requireNewEvent: true,
      sessionKnown: true,
      suppressUserPrompt: message,
    }));
    return;
  }

  if (env.CLOUD_ACP_ALLOW_NO_REPO !== "1") await requireGitHubCheckout(turn.cwd);
  const message = await addImages(turn, env, delivery);
  const isolated = await prepareIsolatedCloudWorktree(turn.cwd, turn.prompt, env, turn.signal);
  if (!isolated) {
    const gitNotice = await checkLocalGitCloudNotice(turn.cwd, "Claude Cloud");
    if (gitNotice) await turn.emit(gitNotice + "\n\n");
  }
  const { model: launchModel, effort: launchEffort } = pickedSettings(turn.session, env);
  const brief = `${message}${launchEffort === "ultracode" ? ultracodeKeyword : ""}\n\n${UNATTENDED_NOTE}`;
  const launchPrompt = isolated
    ? `${brief}\n\n(Branch for this cloud session: \`${isolated.branch}\`, based on \`${isolated.baseRef}\`. Commit and push finished work to \`${isolated.branch}\`.)`
    : brief;
  const launchEnv = turn.session.selectedEnvironment || env.CLOUD_ACP_CLAUDE_ENV || undefined;
  const launchName = env.CLOUD_ACP_DISABLE_SESSION_NAME === "1" ? undefined : sessionNameFromPrompt(turn.prompt);
  const pty = launchCloudPtyCommand(binary, launchPrompt, {
    model: launchModel,
    effort: launchEffort,
    environment: launchEnv,
    permissionMode: env.CLOUD_ACP_CLAUDE_PERMISSION_MODE || "auto",
    name: launchName,
  });
  const launchTurn: ProviderTurn = isolated ? { ...turn, cwd: isolated.worktreeDir } : turn;
  let sessionId: string | undefined;
  const adopt = async (id: string): Promise<void> => {
    delivery.delivered = true;
    await turn.remember(id);
    await turn.updateSession?.({
      unattended: true,
      appliedModel: launchModel ?? "default",
      appliedEffort: launchEffort === "ultracode" ? "xhigh" : launchEffort ?? "default",
      ...(isolated ? { repo: isolated.repo, branch: isolated.branch, baseRef: isolated.baseRef } : {}),
    });
    sessionId = id;
    turn.remoteId = id;
    const metaParts: string[] = [];
    if (isolated) metaParts.push(`Branch: \`${isolated.branch}\``);
    if (launchModel && launchModel !== "default") metaParts.push(`Model: \`${launchModel}\``);
    if (launchEffort) metaParts.push(`Effort: \`${launchEffort}\``);
    if (launchEnv && launchEnv !== "default") metaParts.push(`Environment: \`${launchEnv}\``);
    const metaNote = metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : "";
    await turn.emit("Started a Claude Cloud session. " + claudeLink(id) + metaNote);
  };
  const launch = async (): Promise<string> => {
    let output = "";
    let screen = "";
    const result = await runCommandStream(
      pty.command,
      pty.args,
      launchTurn,
      async (line) => {
        const clean = readableTerminalText(line).trim();
        output = (output + "\n" + clean).slice(-4000);
        const id = clean.match(claudeSessionIdInOutput)?.[1];
        if (!sessionId && id) await adopt(id);
      },
      {
        timeout: 120_000,
        interrupt: "SIGTERM",
        notFoundHint: "Could not find 'claude' on PATH. Install Claude Code or set CLOUD_ACP_CLAUDE_BIN.",
        // The prompt waits for a key, so its last line may never end.
        onOutput: (chunk) => {
          if (sessionId) return;
          screen = (screen + chunk).slice(-8000);
          if (claudeSessionIdInOutput.test(readableTerminalText(screen))) return;
          if (showsTrustPrompt(screen, launchName)) throw new WorkspaceTrustRequiredError(turn.cwd);
        },
      },
    );
    if (!sessionId) requireSuccess(result, false, output.trim(), "Claude Cloud launch");
    return sessionId!;
  };
  try {
    const startedAt = Date.now();
    let reportedRetry = false;
    const launchWithRetries = (): Promise<string> => retryNetwork(launch, {
      signal: turn.signal,
      budgetMs: launchBudgetMs(env),
      // The create call can time out here after the service accepted it, so look before starting another.
      onRetry: async () => {
        if (!reportedRetry) {
          reportedRetry = true;
          await turn.emit("*Claude Cloud did not answer in time. Retrying the launch.*\n\n");
        }
        return isolated ? findLaunchedSession(isolated.branch, startedAt, env, turn.signal) : null;
      },
    });
    const launchedId = await launchWithRetries().catch(async (error: unknown) => {
      if (!(error instanceof WorkspaceTrustRequiredError)) throw error;
      await requestWorkspaceTrust(turn, env);
      return launchWithRetries().catch(async (retryError: unknown) => {
        if (!(retryError instanceof WorkspaceTrustRequiredError)) throw retryError;
        throw new WorkspaceTrustRequiredError((await resolveTrustFolders(turn.cwd)).display);
      });
    });
    if (!sessionId) await adopt(launchedId);
  } finally {
    await isolated?.cleanup({ deleteRemote: !sessionId });
  }

  const canPoll = env.CLOUD_ACP_WAIT_REPLY !== "0" && (await isGitRepoWithOrigin(turn.cwd));
  if (canPoll && sessionId) {
    await turn.emit("\n\n");
    const outcome = await watchAndAnswer(turn, env, {
      requireNewEvent: false,
      resetCursor: true,
      sessionKnown: true,
      suppressUserPrompt: "Task:\n" + launchPrompt,
    });
    delivery.settled = hasReadMessage(outcome);
    if (outcome.settled && !outcome.awaitingAnswer) {
      const prUrl = extractPullRequestUrl(outcome.transcript);
      const reportedBranch = outcome.transcript?.branch || turn.session.branch;
      const finalBranch = isolated ? await pushedBranch(turn.cwd, isolated, reportedBranch) : reportedBranch;
      const prPart = prUrl ? ` · PR: ${prUrl}` : "";
      if (isolated && finalBranch) {
        await turn.emit(
          `\n---\nCloud session finished on \`${finalBranch}\` (base \`${isolated.baseRef}\`). ` +
          `Review with \`git fetch origin ${finalBranch} && git diff origin/${isolated.baseRef}...origin/${finalBranch}\`${prPart} · ${claudeLink(sessionId)}\n`,
        );
      } else if (isolated) {
        await turn.emit(`\n---\nCloud session finished and pushed no commits${prPart} · ${claudeLink(sessionId)}\n`);
      } else if (finalBranch || prUrl) {
        const summaryParts: string[] = [];
        if (finalBranch) summaryParts.push(`Branch: \`${finalBranch}\``);
        if (prUrl) summaryParts.push(`PR: ${prUrl}`);
        summaryParts.push(claudeLink(sessionId));
        await turn.emit(`\n---\nCloud session finished · ${summaryParts.join(" · ")}\n`);
      }
    }
  }
}

export async function loadClaudeSession({ session, sessions, emitUpdate, env, signal }: SessionLoaderContext): Promise<void> {
  if (!session.remoteId) return;
  let transcript = await sessions.getTranscript(session.remoteId);
  const maxAgeMs = Number(env.CLOUD_ACP_CACHE_TTL_MS ?? 60_000);
  const ageMs = transcript?.fetchedAt ? Date.now() - Date.parse(transcript.fetchedAt) : Infinity;
  const shouldRefresh = env.CLOUD_ACP_LOAD_REFRESH !== "0" && (!transcript || ageMs > maxAgeMs);

  if (shouldRefresh) {
    try {
      transcript = await fetchClaudeTranscript({
        remoteId: session.remoteId,
        cwd: session.cwd,
        claudeBin: env.CLOUD_ACP_CLAUDE_BIN || "claude",
        claudeConfigDir: env.CLAUDE_CONFIG_DIR,
        mediaDir: sessions.mediaDirectory,
        env,
        signal,
      });
      await sessions.saveTranscript(session.remoteId, transcript);
    } catch (error) {
      if (!transcript) {
        await emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Claude Cloud session: ${claudeLink(session.remoteId)}\nCould not fetch transcript right now: ${error instanceof Error ? error.message : String(error)}`,
          },
        });
        return;
      }
    }
  }

  if (!transcript || transcript.events.length === 0) {
    await emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `Claude Cloud session: ${claudeLink(session.remoteId)} (no messages yet).`,
      },
    });
    return;
  }

  await emitTranscriptEvents(transcript.events, emitUpdate, {
    mode: "load",
    allEvents: transcript.events,
  });
  if (transcript.requiresAction) {
    await emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `\n*Claude Cloud is waiting for approval or input — open ${claudeLink(session.remoteId)} to respond.*\n`,
      },
    });
  }
  session.syncedEventCount = transcript.events.length;
  session.syncedEventKeys = transcript.events.map((event) => event.key).slice(-MAX_TRACKED_EVENT_KEYS);
  session.lastSyncedAt = transcript.fetchedAt;
  if (transcript.branch) session.branch = transcript.branch;
  if (transcript.requiresAction) session.status = "requires_action";
  else if (transcript.status) session.status = transcript.status;
  if (!session.title && transcript.title) session.title = transcript.title;
  await sessions.save(session);
}

function buildClaudeAuthMethods(
  clientCapabilities: ClientCapabilities | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AuthMethod[] {
  if (!supportsTerminalAuth(clientCapabilities)) return [];
  return [
    {
      id: "claude-login",
      name: "Sign in to Claude",
      description: "Sign in to Claude Code in your terminal (`claude auth login`).",
      type: "terminal",
      args: ["--login"],
      _meta: {
        "terminal-auth": {
          command: env.CLOUD_ACP_CLAUDE_BIN || "claude",
          args: ["auth", "login"],
          label: "Sign in to Claude",
        },
      },
    },
  ];
}

export const claudeProvider: CloudProvider = {
  id: "claude",
  title: "Claude Cloud",
  description: "Claude Code Cloud sessions (claude.ai/code) via official `claude` CLI",
  accentColor: CLAUDE_ACCENT_COLOR,
  acceptsImages: true,
  run: runClaudeTurn,
  loadSession: loadClaudeSession,
  buildSessionConfig: buildClaudeSessionConfig,
  applyConfigOption: applyClaudeConfigOption,
  buildAuthMethods: buildClaudeAuthMethods,
  async runLogin(env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const bin = env.CLOUD_ACP_CLAUDE_BIN || "claude";
    return runInteractiveLogin(
      bin,
      ["auth", "login"],
      `Could not find \`${bin}\`. Install Claude Code first, then run \`claude auth login\`.`,
      env,
    );
  },
  async listRemoteSessions(options: ListRemoteSessionsOptions = {}): Promise<RemoteSessionSummary[]> {
    const env = options.env ?? process.env;
    const claudeBin = env.CLOUD_ACP_CLAUDE_BIN || "claude";
    const filterSlug = options.repo || (options.cwd ? await readGitOriginSlug(options.cwd).catch(() => null) : null);
    const items = await listCloudSessions({
      claudeBin,
      claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      includeArchived: Boolean(options.includeArchived),
      includeBridge: Boolean(options.includeBridge),
      env,
      signal: options.signal,
    });
    return items
      .filter((item) => !filterSlug || item.repo === filterSlug)
      .map((item) => ({
        provider: "claude",
        remoteId: item.remoteId,
        title: item.title,
        status: item.requiresAction ? "requires_action" : item.status,
        repo: item.repo,
        branch: item.branch,
        model: item.model,
        url: item.url,
        requiresAction: item.requiresAction,
        updatedAt: item.updatedAt,
        createdAt: item.createdAt,
      }));
  },
  async discoverIntoSessions({ sessions, cwdFilter, env = process.env, signal }): Promise<void> {
    if (env.CLOUD_ACP_DISABLE_CLOUD_RPC === "1") return;
    await discoverCloudSessions({
      sessions,
      claudeBin: env.CLOUD_ACP_CLAUDE_BIN || "claude",
      claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      searchRoots: defaultWorkspaceRoots(env),
      cwdFilter,
      includeArchived: false,
      timeoutMs: 5_000,
      env,
      signal,
    }).catch(() => {});
  },
  async checkStatus(env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
    const bin = env.CLOUD_ACP_CLAUDE_BIN || "claude";
    const probe = await probeBinaryVersion(bin, ["--version"], env);
    return {
      provider: "claude",
      displayName: "Claude Cloud",
      configured: probe.ok,
      ready: probe.ok,
      detail: probe.ok ? `${probe.output} (${bin})` : `missing (${bin})`,
    };
  },
};
