import type { AuthMethod, ClientCapabilities, SessionConfigOption, ToolKind } from "@agentclientprotocol/sdk";
import {
  emitTranscriptEvents,
  type ClaudeTranscript,
  type TranscriptEvent,
} from "../claude-transcript.js";
import { listCodexModels, type CodexEffort, type CodexModel } from "../codex-models.js";
import type { SessionRecord } from "../sessions.js";
import type {
  CloudProvider,
  NamedOption,
  ProviderStatus,
  ProviderTurn,
  SessionLoaderContext,
} from "./types.js";
import {
  execCommand,
  parseJson,
  parseNamedEnvOptions,
  probeBinaryVersion,
  requireSuccess,
  runCommandStream,
  runInteractiveLogin,
  supportsTerminalAuth,
} from "./utils.js";

export const CODEX_ACCENT_COLOR = "#10a37f";

const DEFAULT_CODEX_MODEL: NamedOption = {
  id: "default",
  name: "Default (Codex Cloud)",
  description: "Use the default model configured in Codex Cloud",
};

const DEFAULT_CODEX_EFFORT: CodexEffort = {
  value: "default",
  name: "Default",
  description: "Use Codex Cloud's default reasoning effort",
};

/** Used only when Codex does not report the levels itself. */
const FALLBACK_CODEX_EFFORTS: CodexEffort[] = [
  { value: "low", name: "Low", description: "Fastest responses with light reasoning" },
  { value: "medium", name: "Medium", description: "Balanced reasoning effort" },
  { value: "high", name: "High", description: "Deep reasoning for complex tasks" },
  { value: "xhigh", name: "Extra High", description: "Extended deep reasoning for difficult tasks" },
];

/** `CLOUD_ACP_CODEX_MODELS` replaces the models Codex reports; `CLOUD_ACP_CODEX_MODEL` only adds to them. */
export function codexModelOptions(
  env: NodeJS.ProcessEnv = process.env,
  available: CodexModel[] = [],
): NamedOption[] {
  const custom = parseNamedEnvOptions(
    env.CLOUD_ACP_CODEX_MODELS,
    env.CLOUD_ACP_CODEX_MODEL,
    "Configured model for Codex Cloud",
  ).filter((item) => item.id !== DEFAULT_CODEX_MODEL.id);
  if (env.CLOUD_ACP_CODEX_MODELS?.trim()) return [DEFAULT_CODEX_MODEL, ...custom];
  const reported = available.map(({ id, name, description }) => ({ id, name, description }));
  const missing = custom.filter((item) => !reported.some((model) => model.id === item.id));
  return [DEFAULT_CODEX_MODEL, ...missing, ...reported];
}

function codexSessionModel(session: Partial<SessionRecord> | undefined, env: NodeJS.ProcessEnv): string {
  return session?.launchModel || session?.selectedModel || env.CLOUD_ACP_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL.id;
}

/** Without a known model, every level that any model reports is offered. */
function codexEffortOptions(modelId: string, available: CodexModel[]): CodexEffort[] {
  const model = available.find((item) => item.id === modelId);
  const reported = model ? model.efforts : available.flatMap((item) => item.efforts);
  const unique = [...new Map(reported.map((effort) => [effort.value, effort])).values()];
  return [DEFAULT_CODEX_EFFORT, ...(unique.length > 0 ? unique : FALLBACK_CODEX_EFFORTS)];
}

function codexSessionEfforts(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv,
  available: CodexModel[],
): { current: string; options: CodexEffort[] } {
  const options = codexEffortOptions(codexSessionModel(session, env), available);
  const configured = session?.selectedEffort || env.CLOUD_ACP_CODEX_EFFORT?.trim();
  // Without a list there is nothing to check the level against, so it stays as configured.
  if (available.length === 0 && configured && !options.some((effort) => effort.value === configured)) {
    options.push({ value: configured, name: configured, description: "Effort configured for this session" });
  }
  const current = [session?.selectedEffort, env.CLOUD_ACP_CODEX_EFFORT?.trim()]
    .find((value) => options.some((effort) => effort.value === value)) ?? DEFAULT_CODEX_EFFORT.value;
  return { current, options };
}

export function codexEnvironmentOptions(env: NodeJS.ProcessEnv = process.env): NamedOption[] {
  return parseNamedEnvOptions(
    env.CLOUD_ACP_CODEX_ENVS,
    env.CLOUD_ACP_CODEX_ENV,
    "Saved Codex Cloud environment (--env)",
  );
}

export function buildCodexSessionConfig(
  session: Partial<SessionRecord> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  available: CodexModel[] = [],
): { configOptions: SessionConfigOption[] } {
  const models = codexModelOptions(env, available);
  const currentModel = codexSessionModel(session, env);
  if (!models.some((model) => model.id === currentModel)) {
    models.push({ id: currentModel, name: currentModel, description: "Model selected for this session" });
  }
  const efforts = codexSessionEfforts(session, env, available);

  const configOptions: SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      description: "Model passed to Codex Cloud (--model)",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: models.map((m) => ({ value: m.id, name: m.name, description: m.description })),
    },
    {
      id: "thought_level",
      name: "Effort",
      description: "Reasoning effort passed to Codex Cloud (--effort)",
      category: "thought_level",
      type: "select",
      currentValue: efforts.current,
      options: efforts.options,
    },
  ];

  const environments = codexEnvironmentOptions(env);
  if (environments.length > 0) {
    const defaultEnv = env.CLOUD_ACP_CODEX_ENV?.trim() || environments[0].id;
    const currentEnv = session?.selectedEnvironment || defaultEnv;
    configOptions.push({
      id: "environment",
      name: "Environment",
      description: "Saved Codex Cloud environment (--env)",
      type: "select",
      currentValue: currentEnv,
      options: [
        { value: "default", name: "Default", description: "Use Codex Cloud's default environment" },
        ...environments.map((e) => ({ value: e.id, name: e.name, description: e.description })),
      ],
    });
  }

  return { configOptions };
}

export function applyCodexConfigOption(
  session: Partial<SessionRecord>,
  configId: string,
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  available: CodexModel[] = [],
): { configOptions: SessionConfigOption[] } {
  if (configId === "model") {
    if (typeof value !== "string" || !value.trim()) throw new Error("Expected a non-empty model value");
    const clean = value.trim();
    const previous = codexSessionModel(session, env);
    if (session.remoteId && clean !== previous) {
      throw new Error("Codex Cloud keeps the model a session started with. Start a new session to use another model.");
    }
    if (clean === "default") delete session.selectedModel;
    else session.selectedModel = clean;
    const current = codexSessionModel(session, env);
    if (current !== previous && !codexEffortOptions(current, available).some((effort) => effort.value === session.selectedEffort)) {
      delete session.selectedEffort;
    }
    return buildCodexSessionConfig(session, env, available);
  }
  if (configId === "thought_level" || configId === "effort" || configId === "thinking") {
    const clean = typeof value === "string" ? value.trim() : "";
    const { options } = codexSessionEfforts(session, env, available);
    if (!options.some((effort) => effort.value === clean)) {
      throw new Error(`Unsupported Codex Cloud effort level: ${String(value)}`);
    }
    if (clean === "default") delete session.selectedEffort;
    else session.selectedEffort = clean;
    return buildCodexSessionConfig(session, env, available);
  }
  if (configId === "environment") {
    if (typeof value !== "string" || !value.trim()) throw new Error("Expected a non-empty environment value");
    const clean = value.trim();
    if (clean === "default") delete session.selectedEnvironment;
    else session.selectedEnvironment = clean;
    return buildCodexSessionConfig(session, env, available);
  }
  throw new Error(`Unknown Codex Cloud config option: ${configId}`);
}

const codexAttachCommandPattern =
  /^\/?(?:attach|watch|resume)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{8,128})$/i;

function summarizeCodexItem(item: Record<string, unknown>): {
  name: string;
  title: string;
  kind: ToolKind;
  rawInput: Record<string, unknown>;
} | null {
  const type = typeof item.type === "string" ? item.type : "";
  if (type === "command_execution") {
    const command = typeof item.command === "string" ? item.command.trim() : "";
    const short = command.split(/\r?\n/)[0].slice(0, 100);
    return {
      name: "Bash",
      title: short ? `Bash: ${short}` : "Bash",
      kind: "execute",
      rawInput: { command },
    };
  }
  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes
      .map((entry) => (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).path === "string"
        ? (entry as Record<string, unknown>).path as string
        : null))
      .filter((p): p is string => Boolean(p));
    const label = paths.length > 0 ? paths.slice(0, 3).join(", ") + (paths.length > 3 ? ` (+${paths.length - 3})` : "") : "files";
    return {
      name: "Edit",
      title: `Edit: ${label}`,
      kind: "edit",
      rawInput: { changes },
    };
  }
  if (type === "mcp_tool_call") {
    const server = typeof item.server === "string" ? item.server : "mcp";
    const tool = typeof item.tool === "string" ? item.tool : "call";
    const name = `mcp__${server}__${tool}`;
    return {
      name,
      title: `${server}/${tool}`,
      kind: "other",
      rawInput: item.arguments && typeof item.arguments === "object"
        ? (item.arguments as Record<string, unknown>)
        : {},
    };
  }
  if (type === "web_search") {
    const query = typeof item.query === "string" ? item.query : "";
    return {
      name: "WebSearch",
      title: query ? `WebSearch: ${query.slice(0, 100)}` : "WebSearch",
      kind: "fetch",
      rawInput: { query },
    };
  }
  return null;
}

function extractCodexItemOutput(item: Record<string, unknown>): { text: string; isError: boolean } {
  const type = typeof item.type === "string" ? item.type : "";
  const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
  if (type === "command_execution") {
    const aggregated = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
    const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
    const isError = status === "failed" || (exitCode !== null && exitCode !== 0);
    const suffix = exitCode !== null && exitCode !== 0 ? `\n(exit code ${exitCode})` : "";
    return { text: (aggregated.trim() + suffix).trim().slice(0, 12_000), isError };
  }
  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const lines = changes
      .map((entry) => {
        if (!entry || typeof entry !== "object") return null;
        const obj = entry as Record<string, unknown>;
        const kind = typeof obj.kind === "string" ? obj.kind : "update";
        const path = typeof obj.path === "string" ? obj.path : "";
        return path ? `${kind}: ${path}` : null;
      })
      .filter((line): line is string => Boolean(line));
    return { text: lines.join("\n"), isError: status === "failed" };
  }
  if (type === "mcp_tool_call") {
    const error = item.error && typeof item.error === "object"
      ? (item.error as Record<string, unknown>).message
      : undefined;
    if (typeof error === "string" && error) return { text: error, isError: true };
    const result = item.result;
    if (typeof result === "string") return { text: result.slice(0, 12_000), isError: status === "failed" };
    if (result !== undefined) {
      try {
        return { text: JSON.stringify(result).slice(0, 12_000), isError: status === "failed" };
      } catch {
        return { text: "", isError: status === "failed" };
      }
    }
    return { text: "", isError: status === "failed" };
  }
  if (type === "web_search") {
    const result = typeof item.result === "string" ? item.result : "";
    return { text: result.slice(0, 8_000), isError: status === "failed" };
  }
  return { text: "", isError: status === "failed" };
}

export async function runCodexTurn(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void> {
  const binary = env.CLOUD_ACP_CODEX_BIN || "codex";
  const trimmed = turn.prompt.trim();

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(codexAttachCommandPattern);
    if (attachMatch) {
      const remoteId = attachMatch[1];
      await turn.remember(remoteId);
      turn.remoteId = remoteId;
      await turn.emit(`Attached to Codex Cloud thread \`${remoteId}\`. Send your next message to continue it.`);
      return;
    }
  }

  const launchModel = codexSessionModel(turn.session, env);
  const hasEffort = Boolean(turn.session?.selectedEffort || env.CLOUD_ACP_CODEX_EFFORT?.trim());
  const launchEffort = hasEffort ? codexSessionEfforts(turn.session, env, await listCodexModels(env)).current : "default";
  const launchEnv = turn.session?.selectedEnvironment || env.CLOUD_ACP_CODEX_ENV || "";
  const envFlag = env.CLOUD_ACP_CODEX_ENV_FLAG || "--env";

  const args = ["exec", "--cloud", "--json"];
  // Codex rejects --model on resume, even when it names the model the session already uses.
  if (!turn.remoteId && launchModel !== "default") args.push("--model", launchModel);
  if (launchEffort !== "default") args.push("--effort", launchEffort);
  if (turn.remoteId) {
    args.push("resume", "--", turn.remoteId, "-");
  } else {
    if (launchEnv && launchEnv !== "default") args.push(envFlag, launchEnv);
    args.push("--", "-");
  }

  const startedTools = new Set<string>();
  const turnEvents: TranscriptEvent[] = [
    {
      key: `user:${Date.now()}:0`,
      kind: "user",
      timestamp: new Date().toISOString(),
      text: turn.prompt,
    },
  ];
  let eventSeq = 1;
  let complete = false;
  let detail: string | undefined;
  let sawThread = false;
  let threadId = turn.remoteId || "";

  const result = await runCommandStream(
    binary,
    args,
    turn,
    async (line) => {
      const event = parseJson(line);
      if (!event) return;
      const now = new Date().toISOString();
      switch (event.type) {
        case "thread.started":
          if (typeof event.thread_id !== "string" || !event.thread_id || event.thread_id.startsWith("-")) {
            throw new Error("Codex Cloud returned an invalid thread ID");
          }
          threadId = event.thread_id;
          if (!turn.remoteId) turn.session.launchModel = launchModel;
          await turn.remember(event.thread_id);
          sawThread = true;
          break;
        case "item.started": {
          const item = event.item && typeof event.item === "object" ? (event.item as Record<string, unknown>) : null;
          if (!item) break;
          const summary = summarizeCodexItem(item);
          if (!summary) break;
          const toolCallId = typeof item.id === "string" && item.id ? item.id : `codex_tool_${eventSeq++}`;
          if (!startedTools.has(toolCallId)) {
            startedTools.add(toolCallId);
            await turn.emitUpdate({
              sessionUpdate: "tool_call",
              toolCallId,
              title: summary.title,
              name: summary.name,
              kind: summary.kind,
              status: "in_progress",
              rawInput: summary.rawInput,
            });
            turnEvents.push({
              key: `codex:${toolCallId}:call`,
              kind: "tool_call",
              toolCallId,
              timestamp: now,
              name: summary.name,
              input: summary.rawInput,
            });
          }
          break;
        }
        case "item.completed": {
          const item = event.item && typeof event.item === "object" ? (event.item as Record<string, unknown>) : null;
          if (!item) break;
          if (item.type === "agent_message" && typeof item.text === "string") {
            await turn.emit(item.text);
            turnEvents.push({
              key: `codex:${typeof item.id === "string" ? item.id : eventSeq++}:assistant`,
              kind: "assistant",
              timestamp: now,
              text: item.text,
              model: launchModel !== "default" ? launchModel : null,
            });
            break;
          }
          if (item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) {
            await turn.emitUpdate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: item.text },
            });
            turnEvents.push({
              key: `codex:${typeof item.id === "string" ? item.id : eventSeq++}:thought`,
              kind: "thought",
              timestamp: now,
              text: item.text,
            });
            break;
          }
          const summary = summarizeCodexItem(item);
          if (summary) {
            const toolCallId = typeof item.id === "string" && item.id ? item.id : `codex_tool_${eventSeq++}`;
            if (!startedTools.has(toolCallId)) {
              startedTools.add(toolCallId);
              await turn.emitUpdate({
                sessionUpdate: "tool_call",
                toolCallId,
                title: summary.title,
                name: summary.name,
                kind: summary.kind,
                status: "in_progress",
                rawInput: summary.rawInput,
              });
              turnEvents.push({
                key: `codex:${toolCallId}:call`,
                kind: "tool_call",
                toolCallId,
                timestamp: now,
                name: summary.name,
                input: summary.rawInput,
              });
            }
            const out = extractCodexItemOutput(item);
            await turn.emitUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: out.isError ? "failed" : "completed",
              content: out.text ? [{ type: "content", content: { type: "text", text: out.text } }] : [],
            });
            turnEvents.push({
              key: `codex:${toolCallId}:result`,
              kind: "tool_result",
              toolCallId,
              timestamp: now,
              output: out.text,
              isError: out.isError,
            });
          }
          break;
        }
        case "turn.completed":
          complete = true;
          break;
        case "error":
          if (typeof event.message === "string") detail = event.message;
          break;
        case "turn.failed": {
          const err = event.error && typeof event.error === "object" ? (event.error as Record<string, unknown>) : null;
          if (typeof err?.message === "string") detail = err.message;
          break;
        }
      }
    },
    {
      input: turn.prompt,
      notFoundHint: `Could not find '${binary}' on PATH. Install the Codex CLI or set CLOUD_ACP_CODEX_BIN.`,
    },
  );
  if (result.code === 0 && (!complete || !sawThread)) {
    detail ||= "The CLI exited before reporting a thread and a completed turn";
  }
  requireSuccess(result, complete && sawThread, detail, "Codex Cloud");

  if (threadId && turn.saveTranscript && turnEvents.length > 1) {
    const previous = await turn.getTranscript?.(threadId).catch(() => undefined);
    const mergedEvents = previous?.events?.length ? [...previous.events, ...turnEvents] : turnEvents;
    const transcript: ClaudeTranscript = {
      remoteId: threadId,
      repo: turn.session.repo ?? previous?.repo ?? null,
      title: turn.session.title ?? previous?.title ?? turn.prompt.split(/\r?\n/)[0].trim().slice(0, 80),
      branch: turn.session.branch ?? previous?.branch ?? null,
      model: launchModel !== "default" ? launchModel : (previous?.model ?? null),
      vmSessionId: null,
      lastTimestamp: new Date().toISOString(),
      turnComplete: true,
      hasStopMarker: true,
      status: "idle",
      events: mergedEvents,
      fetchedAt: new Date().toISOString(),
    };
    await turn.saveTranscript(threadId, transcript).catch(() => {});
  }
}

export async function loadCodexSession({ session, sessions, emitUpdate }: SessionLoaderContext): Promise<void> {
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
      text: `Resumed Codex Cloud session \`${session.remoteId}\`.`,
    },
  });
}

function buildCodexAuthMethods(
  clientCapabilities: ClientCapabilities | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AuthMethod[] {
  if (!supportsTerminalAuth(clientCapabilities)) return [];
  return [
    {
      id: "codex-login",
      name: "Sign in to Codex",
      description: "Sign in to Codex in your terminal (`codex login`).",
      type: "terminal",
      args: ["--login"],
      _meta: {
        "terminal-auth": {
          command: env.CLOUD_ACP_CODEX_BIN || "codex",
          args: ["login"],
          label: "Sign in to Codex",
        },
      },
    },
  ];
}

export const codexProvider: CloudProvider = {
  id: "codex",
  title: "Codex Cloud",
  description: "OpenAI Codex Cloud sessions via official `codex exec --cloud` CLI",
  accentColor: CODEX_ACCENT_COLOR,
  run: runCodexTurn,
  loadSession: loadCodexSession,
  async buildSessionConfig(session, env = process.env) {
    return buildCodexSessionConfig(session, env, await listCodexModels(env));
  },
  async applyConfigOption(session, configId, value, env = process.env) {
    return applyCodexConfigOption(session, configId, value, env, await listCodexModels(env));
  },
  buildAuthMethods: buildCodexAuthMethods,
  async runLogin(env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const bin = env.CLOUD_ACP_CODEX_BIN || "codex";
    return runInteractiveLogin(
      bin,
      ["login"],
      `Could not find \`${bin}\`. Install the Codex CLI first, then run \`codex login\`.`,
      env,
    );
  },
  async checkStatus(env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
    const bin = env.CLOUD_ACP_CODEX_BIN || "codex";
    const probe = await probeBinaryVersion(bin, ["--version"], env);
    if (!probe.ok) {
      return {
        provider: "codex",
        displayName: "Codex Cloud",
        configured: false,
        ready: false,
        detail: `not installed (${bin})`,
      };
    }
    const login = await execCommand(bin, ["login", "status"], { env, timeout: 5_000 }).catch(() => null);
    const loginLine = login?.stdout.trim().split(/\r?\n/)[0] || login?.stderr.trim().split(/\r?\n/)[0] || "";
    const loggedIn = Boolean(login && login.code === 0) || Boolean(env.OPENAI_API_KEY);
    return {
      provider: "codex",
      displayName: "Codex Cloud",
      configured: loggedIn,
      ready: loggedIn,
      detail: loggedIn
        ? `${probe.output}${loginLine ? ` — ${loginLine}` : ""}`
        : `${probe.output} — not signed in (run \`codex login\`)`,
    };
  },
  async t3Registration({ env }) {
    const bin = env.CLOUD_ACP_CODEX_BIN || "codex";
    return {
      providerId: "acpRegistry_codex_cloud",
      displayName: "Codex Cloud",
      accentColor: CODEX_ACCENT_COLOR,
      commandArgs: ["codex"],
      env: [{ name: "CLOUD_ACP_CODEX_BIN", value: bin, sensitive: false }],
    };
  },
};
