import { execFile as execFileCallback, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify, stripVTControlCharacters } from "node:util";
import {
  claudeLink,
  claudeSessionIdPattern,
  emitTranscriptEvents,
  fetchClaudeTranscript,
  isGitRepoWithOrigin,
  readGitOriginSlug,
  summarizeToolTitle,
  toolKindForName,
} from "./claude-transcript.mjs";
import {
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_PORT,
  connectRelayClient,
  defaultRelayStateRoot,
  readRelaySecret,
} from "./relay.mjs";

const execFile = promisify(execFileCallback);

async function run(command, args, turn, onLine, { input, timeout, interrupt = "SIGINT" } = {}) {
  turn.signal.throwIfAborted();
  const child = spawn(command, args, {
    cwd: turn.cwd,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);

  let killTimer;
  let timedOut = false;
  const stop = () => {
    if (killTimer) return;
    child.kill(interrupt);
    killTimer = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
  };
  const timeoutTimer = timeout && setTimeout(() => {
    timedOut = true;
    stop();
  }, timeout).unref();
  turn.signal.addEventListener("abort", stop, { once: true });

  const exit = new Promise((resolve, reject) => {
    child.once("error", (error) => {
      if (error.code === "ENOENT") {
        reject(new Error(`Could not find '${command}' on PATH. Install it or set CLOUD_ACP_CLAUDE_BIN / CLOUD_ACP_CODEX_BIN.`));
        return;
      }
      reject(error);
    });
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const read = async () => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) await onLine(line);
  };
  try {
    const [{ code, signal }] = await Promise.all([exit, read()]);
    turn.signal.throwIfAborted();
    return { code, signal, stderr: stderr.trim(), timedOut };
  } catch (error) {
    stop();
    await exit.catch(() => {});
    throw error;
  } finally {
    turn.signal.removeEventListener("abort", stop);
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
  }
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function requireSuccess(result, complete, detail, label) {
  if (result.timedOut) {
    throw new Error(`${label} timed out. Check the cloud session list before retrying.`);
  }
  if (result.code === 0 && complete) return;
  const message = detail || result.stderr || result.signal || `exit code ${result.code}`;
  throw new Error(`${label}: ${message}`);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function codex(turn, env) {
  const binary = env.CLOUD_ACP_CODEX_BIN || "codex";
  const args = ["exec", "--cloud", "--json"];
  if (turn.remoteId) {
    args.push("resume", "--", turn.remoteId, "-");
  } else {
    if (env.CLOUD_ACP_CODEX_ENV) args.push("--cloud-env", env.CLOUD_ACP_CODEX_ENV);
    args.push("--", "-");
  }

  let complete = false;
  let detail;
  let sawThread = false;
  const result = await run(binary, args, turn, async (line) => {
    const event = parseJson(line);
    switch (event?.type) {
      case "thread.started":
        if (typeof event.thread_id !== "string" || !event.thread_id || event.thread_id.startsWith("-")) {
          throw new Error("Codex Cloud returned an invalid thread ID");
        }
        await turn.remember(event.thread_id);
        sawThread = true;
        break;
      case "item.completed":
        if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
          await turn.emit(event.item.text);
        }
        break;
      case "turn.completed":
        complete = true;
        break;
      case "error":
        detail = event.message;
        break;
      case "turn.failed":
        detail = event.error?.message || detail;
        break;
    }
  }, { input: turn.prompt });
  if (result.code === 0 && (!complete || !sawThread)) {
    detail ||= "The CLI exited before reporting a thread and a completed turn";
  }
  requireSuccess(result, complete && sawThread, detail, "Codex Cloud");
}

const DEFAULT_CLAUDE_MODELS = [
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
];

const VALID_EFFORTS = new Set(CLAUDE_EFFORT_LEVELS.map((level) => level.value));

export function claudeModelOptions(env = process.env) {
  const custom = (env.CLOUD_ACP_CLAUDE_MODELS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id, ...nameParts] = entry.split("=");
      const cleanId = id.trim();
      const name = nameParts.join("=").trim() || cleanId;
      return cleanId ? { id: cleanId, name, description: "Custom Anthropic model for Claude Cloud" } : null;
    })
    .filter(Boolean);
  const models = custom.length > 0 ? custom : DEFAULT_CLAUDE_MODELS;
  const seen = new Set(models.map((m) => m.id));
  const configured = env.CLOUD_ACP_CLAUDE_MODEL?.trim();
  if (configured && configured !== "default" && !seen.has(configured)) {
    return [{ id: configured, name: configured, description: "Configured Anthropic model for Claude Cloud" }, ...models];
  }
  return models;
}

export function buildClaudeSessionConfig(session, env = process.env) {
  const models = claudeModelOptions(env);
  const defaultModel = (env.CLOUD_ACP_CLAUDE_MODEL && env.CLOUD_ACP_CLAUDE_MODEL !== "default")
    ? env.CLOUD_ACP_CLAUDE_MODEL.trim()
    : models[0].id;
  const currentModel = (session?.selectedModel && session.selectedModel !== "default")
    ? session.selectedModel
    : defaultModel;
  const defaultEffort = VALID_EFFORTS.has(env.CLOUD_ACP_CLAUDE_EFFORT || "")
    ? env.CLOUD_ACP_CLAUDE_EFFORT
    : "high";
  const currentEffort = VALID_EFFORTS.has(session?.selectedEffort || "")
    ? session.selectedEffort
    : defaultEffort;

  return {
    configOptions: [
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
    ],
  };
}

export function applyClaudeConfigOption(session, configId, value, env = process.env) {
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
      throw new Error(`Unsupported Claude Cloud effort level: ${value}`);
    }
    session.selectedEffort = value.trim();
    return buildClaudeSessionConfig(session, env);
  }
  throw new Error(`Unknown Claude Cloud config option: ${configId}`);
}

const claudeSessionIdInOutput = /(?:https:\/\/claude\.ai\/code\/|Session ID:\s*|--teleport\s+)((?:session|cse)_[A-Za-z0-9]+)\b/;
const attachCommandPattern = /^(?:\/?(attach|watch)(?:\s+--watch)?\s+)?(?:https:\/\/claude\.ai\/code\/)?((?:session|cse)_[A-Za-z0-9]+)(?:\?\S*)?$/i;
const syncCommandPattern = /^\/?(?:sync|refresh)$/i;
const watchCommandPattern = /^\/?watch(?:\s+(\d+(?:\.\d+)?))?$/i;

function formatCloudHeader(remoteId, transcript, verb) {
  const parts = [`${verb} ${claudeLink(remoteId)}`];
  if (transcript?.branch) parts.push(`Branch: \`${transcript.branch}\``);
  if (transcript?.model) parts.push(`Model: \`${transcript.model}\``);
  return parts.join(" · ") + "\n\n";
}

const MAX_TRACKED_EVENT_KEYS = 5_000;

function computeEventDelta(events, session, resetCursor) {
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

function sleepInterruptible(ms, signal) {
  let wakeFn = null;
  const promise = new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    wakeFn = finish;
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, wake: () => wakeFn?.() };
}

function summarizeHookToolResponse(response, errorText) {
  if (typeof errorText === "string" && errorText.trim()) return errorText.trim().slice(0, 8000);
  if (typeof response === "string") return response.trim().slice(0, 8000);
  if (response && typeof response === "object") {
    if (typeof response.stdout === "string" || typeof response.stderr === "string") {
      const combined = [response.stdout, response.stderr].filter(Boolean).join("\n").trim();
      if (combined) return combined.slice(0, 8000);
    }
    if (typeof response.text === "string" && response.text.trim()) {
      return response.text.trim().slice(0, 8000);
    }
    try {
      return JSON.stringify(response).slice(0, 4000);
    } catch {
      return "";
    }
  }
  return "";
}

async function openRelaySubscription(turn, env, handlers) {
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

async function fetchAndEmitDelta(turn, env, {
  resetCursor = false,
  headerVerb = null,
  emitEmptyNote = false,
  suppressUserPrompt,
  skipToolCallIds,
  skipToolResultIds,
} = {}) {
  const binary = env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const transcript = await fetchClaudeTranscript({
    remoteId: turn.remoteId,
    cwd: turn.cwd,
    claudeBin: binary,
    claudeConfigDir: env.CLAUDE_CONFIG_DIR,
    mediaDir: turn.mediaDir,
    env,
    signal: turn.signal,
  });
  await turn.saveTranscript?.(turn.remoteId, transcript);

  const { delta, nextKeys } = computeEventDelta(transcript.events, turn.session, resetCursor);

  if (headerVerb) {
    await turn.emit(formatCloudHeader(turn.remoteId, transcript, headerVerb));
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
    await turn.emit(`No new events in Claude Cloud yet. ${claudeLink(turn.remoteId)}`);
  }

  await turn.updateSession?.({
    repo: transcript.repo ?? turn.session.repo,
    branch: transcript.branch ?? turn.session.branch,
    vmSessionId: transcript.vmSessionId ?? turn.session.vmSessionId,
    title: turn.session.title || transcript.title,
    syncedEventCount: transcript.events.length,
    syncedEventKeys: nextKeys,
    lastSyncedAt: transcript.fetchedAt,
  });
  return { transcript, delta };
}

async function watchClaudeUntilDone(turn, env, {
  requireNewEvent = false,
  maxMinutes = Number(env.CLOUD_ACP_WATCH_MINUTES || 30),
  headerVerb = null,
  resetCursor = false,
  suppressUserPrompt,
} = {}) {
  const basePollMs = Math.max(Number(env.CLOUD_ACP_POLL_MS || 20_000), 50);
  const hookPollMs = Math.max(Number(env.CLOUD_ACP_HOOK_POLL_MS || 60_000), basePollMs);
  const deadline = Date.now() + Math.min(Math.max(maxMinutes, 0.05), 60) * 60_000;
  let emittedHeader = !headerVerb;
  let stableCompletePolls = 0;
  let consecutiveErrors = 0;
  let promptSuppressed = false;
  let sawNewEvent = !requireNewEvent;
  let firstPoll = true;

  const hookEmittedCalls = new Set();
  const hookCompletedCalls = new Set();
  let lastHookEventAt = 0;
  let stopHookEvent = null;
  let activeSleep = null;
  let activePermissionCount = 0;

  const relay = await openRelaySubscription(turn, env, {
    onEvent: async (event) => {
      if (turn.signal.aborted) return;
      lastHookEventAt = Date.now();
      sawNewEvent = true;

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
        stopHookEvent = event;
        activeSleep?.wake();
      }
    },
    onPermissionRequest: async (req) => {
      if (turn.signal.aborted) return;
      lastHookEventAt = Date.now();
      sawNewEvent = true;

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
      const stoppedBeforePoll = Boolean(stopHookEvent);
      try {
        const { transcript, delta } = await fetchAndEmitDelta(turn, env, {
          resetCursor: firstPoll && resetCursor,
          headerVerb: emittedHeader ? null : headerVerb,
          emitEmptyNote: false,
          suppressUserPrompt: promptSuppressed ? undefined : suppressUserPrompt,
          skipToolCallIds: hookEmittedCalls,
          skipToolResultIds: hookCompletedCalls,
        });
        firstPoll = false;
        emittedHeader = true;
        consecutiveErrors = 0;
        if (delta.length > 0) sawNewEvent = true;
        if (delta.some((event) => event.kind === "user")) promptSuppressed = true;

        if (relay && (transcript.vmSessionId || transcript.branch || transcript.repo)) {
          await relay.updateMatch({
            vmSessionId: transcript.vmSessionId ?? turn.session.vmSessionId,
            repo: transcript.repo ?? turn.session.repo,
            branch: transcript.branch ?? turn.session.branch,
          });
        }

        const hasEnoughEvents = sawNewEvent && (transcript.events.length > 0 || stoppedBeforePoll);
        const readyToFinish = hasEnoughEvents && (transcript.turnComplete || stoppedBeforePoll) && activePermissionCount === 0;

        if (stoppedBeforePoll && activePermissionCount === 0) {
          const emittedAssistant = delta.some((e) => e.kind === "assistant");
          if (!emittedAssistant && !transcript.turnComplete && stopHookEvent?.lastAssistantMessage) {
            await turn.emit(stopHookEvent.lastAssistantMessage + "\n");
          }
          return { settled: true, transcript };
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
        if (stoppedBeforePoll && stopHookEvent?.lastAssistantMessage) {
          await turn.emit(stopHookEvent.lastAssistantMessage + "\n");
          return { settled: true };
        }
        consecutiveErrors += 1;
        // Newly created cloud VMs can take a few seconds before teleport sees them.
        if (consecutiveErrors >= 3 || Date.now() >= deadline) throw error;
      }

      if (Date.now() >= deadline) {
        await turn.emit(`\nStill running in Claude Cloud — send \`/watch\` to keep following. ${claudeLink(turn.remoteId)}`);
        return { settled: false };
      }

      const hooksLive = lastHookEventAt > 0 && Date.now() - lastHookEventAt < 120_000;
      const waitMs = Math.min(hooksLive ? hookPollMs : basePollMs, Math.max(deadline - Date.now(), 0));
      activeSleep = sleepInterruptible(waitMs, turn.signal);
      await activeSleep.promise;
      activeSleep = null;
    }
  } finally {
    await relay?.close();
  }
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function launchCloudPtyCommand(binary, prompt, { model, effort } = {}) {
  const taskArg = "Task:\n" + prompt;
  const extra = [];
  if (model && model !== "default") extra.push("--model", model);
  if (effort && VALID_EFFORTS.has(effort)) extra.push("--effort", effort);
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

function branchSlugFromPrompt(prompt) {
  const firstLine = String(prompt || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*`\s-]+/, "").trim())
    .find(Boolean) || "";
  const slug = firstLine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/, "");
  const suffix = randomBytes(2).toString("hex");
  return slug ? `claude/acp-${slug}-${suffix}` : `claude/acp-${randomBytes(4).toString("hex")}`;
}

// Creating an isolated pushed branch in a disposable worktree lets parallel cloud sessions
// start cleanly from origin without colliding or touching the user's local checkout.
async function prepareIsolatedCloudWorktree(cwd, prompt, env) {
  if (env.CLOUD_ACP_AUTO_BRANCH !== "1") return null;
  const repo = await readGitOriginSlug(cwd).catch(() => null);
  if (!repo) return null;

  const symref = await execFile("git", ["-C", cwd, "ls-remote", "--symref", "origin", "HEAD"], { timeout: 15_000 })
    .then((r) => r.stdout.match(/ref: refs\/heads\/([^\t\r\n]+)\tHEAD/)?.[1] || "main")
    .catch(() => null);
  if (!symref) return null;

  const currentBranch = await execFile("git", ["-C", cwd, "branch", "--show-current"], { timeout: 5_000 })
    .then((r) => r.stdout.trim())
    .catch(() => "");
  let baseRef = symref;
  if (currentBranch && currentBranch !== symref) {
    const remoteHasBranch = await execFile("git", ["-C", cwd, "ls-remote", "--heads", "origin", currentBranch], { timeout: 10_000 })
      .then((r) => Boolean(r.stdout.trim()))
      .catch(() => false);
    if (remoteHasBranch) baseRef = currentBranch;
  }

  const branch = branchSlugFromPrompt(prompt);
  const workDir = await mkdtemp(join(tmpdir(), "cloud-acp-launch-"));
  const worktreeDir = join(workDir, "repo");
  let worktreeAdded = false;
  let branchPushed = false;

  const cleanup = async ({ deleteRemote = false } = {}) => {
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
    await execFile("git", ["-C", cwd, "fetch", "-q", "origin", baseRef], { timeout: 20_000 });
    await execFile("git", ["-C", cwd, "worktree", "add", "-q", "--no-track", "-b", branch, worktreeDir, "FETCH_HEAD"], { timeout: 20_000 });
    worktreeAdded = true;
    await execFile("git", ["-C", worktreeDir, "push", "-q", "--no-verify", "-u", "origin", branch], { timeout: 20_000 });
    branchPushed = true;
    return { repo, branch, baseRef, worktreeDir, cleanup };
  } catch {
    await cleanup({ deleteRemote: true });
    return null;
  }
}

async function claude(turn, env) {
  const binary = env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const trimmed = turn.prompt.trim();

  if (!turn.remoteId) {
    const attachMatch = trimmed.match(attachCommandPattern);
    if (attachMatch) {
      const verb = (attachMatch[1] || "attach").toLowerCase();
      const forceWatch = verb === "watch" || /--watch/i.test(trimmed);
      const remoteId = attachMatch[2];
      await turn.remember(remoteId);
      turn.remoteId = remoteId;

      if (forceWatch) {
        await watchClaudeUntilDone(turn, env, {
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
        await watchClaudeUntilDone(turn, env, {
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
      const minutes = Number(watchMatch[1] ?? env.CLOUD_ACP_WATCH_MINUTES ?? 30);
      await watchClaudeUntilDone(turn, env, {
        requireNewEvent: false,
        maxMinutes: minutes,
      });
      return;
    }

    let response;
    const result = await run(
      binary,
      ["-p", "--cloud", turn.remoteId, "--output-format", "json"],
      turn,
      (line) => { response = parseJson(line) ?? response; },
      { timeout: 120_000, input: turn.prompt },
    );
    requireSuccess(result, response?.ok === true && response.session_id === turn.remoteId, response?.error, "Claude Cloud follow-up");

    const canPoll = env.CLOUD_ACP_WAIT_REPLY !== "0" && (await isGitRepoWithOrigin(turn.cwd));
    if (!canPoll) {
      await turn.emit("Follow-up queued in Claude Cloud. " + claudeLink(turn.remoteId));
      return;
    }

    const initialDelayMs = Math.min(Math.max(Number(env.CLOUD_ACP_POLL_MS || 20_000), 50), 5000);
    await sleep(initialDelayMs, turn.signal);
    await watchClaudeUntilDone(turn, env, {
      requireNewEvent: true,
      suppressUserPrompt: turn.prompt,
    });
    return;
  }

  const isolated = await prepareIsolatedCloudWorktree(turn.cwd, turn.prompt, env);
  const launchPrompt = isolated
    ? `${turn.prompt}\n\n(Branch for this cloud session: \`${isolated.branch}\`, based on \`${isolated.baseRef}\`. Commit and push finished work to \`${isolated.branch}\`.)`
    : turn.prompt;
  const launchModel = turn.session.selectedModel || env.CLOUD_ACP_CLAUDE_MODEL || undefined;
  const launchEffort = turn.session.selectedEffort || env.CLOUD_ACP_CLAUDE_EFFORT || undefined;
  const pty = launchCloudPtyCommand(binary, launchPrompt, { model: launchModel, effort: launchEffort });
  const launchTurn = isolated ? { ...turn, cwd: isolated.worktreeDir } : turn;
  let sessionId;
  let output = "";
  try {
    const result = await run(
      pty.command,
      pty.args,
      launchTurn,
      async (line) => {
        const clean = stripVTControlCharacters(line).trim();
        if (!sessionId && /Quick\s*safety\s*check/i.test(clean)) {
          throw new Error("Claude Code requires workspace trust. Open Claude Code in this checkout and review its trust prompt before retrying.");
        }
        output = (output + "\n" + clean).slice(-4000);
        const id = clean.match(claudeSessionIdInOutput)?.[1];
        if (!sessionId && id) {
          await turn.remember(id);
          if (isolated) {
            await turn.updateSession?.({ repo: isolated.repo, branch: isolated.branch, baseRef: isolated.baseRef });
          }
          sessionId = id;
          turn.remoteId = id;
          const metaParts = [];
          if (isolated) metaParts.push(`Branch: \`${isolated.branch}\``);
          if (launchModel && launchModel !== "default") metaParts.push(`Model: \`${launchModel}\``);
          if (launchEffort) metaParts.push(`Effort: \`${launchEffort}\``);
          const metaNote = metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : "";
          await turn.emit("Started a Claude Cloud session. " + claudeLink(id) + metaNote);
        }
      },
      { timeout: 120_000, interrupt: "SIGTERM" },
    );
    requireSuccess(result, Boolean(sessionId), output.trim(), "Claude Cloud launch");
  } finally {
    await isolated?.cleanup({ deleteRemote: !sessionId });
  }

  const canPoll = env.CLOUD_ACP_WAIT_REPLY !== "0" && (await isGitRepoWithOrigin(turn.cwd));
  if (canPoll) {
    await turn.emit("\n\n");
    const outcome = await watchClaudeUntilDone(turn, env, {
      requireNewEvent: false,
      resetCursor: true,
      suppressUserPrompt: "Task:\n" + launchPrompt,
    });
    if (outcome?.settled && isolated) {
      await turn.emit(
        `\n---\nCloud session finished on \`${isolated.branch}\` (base \`${isolated.baseRef}\`). ` +
        `Review with \`git fetch origin ${isolated.branch} && git diff origin/${isolated.baseRef}...origin/${isolated.branch}\` · ${claudeLink(sessionId)}\n`,
      );
    }
  }
}

async function loadClaudeSession({ session, sessions, emitUpdate, env, signal }) {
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
            text: `Claude Cloud session: ${claudeLink(session.remoteId)}\nCould not fetch transcript right now: ${error.message}`,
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
  session.syncedEventCount = transcript.events.length;
  session.syncedEventKeys = transcript.events.map((event) => event.key).slice(-MAX_TRACKED_EVENT_KEYS);
  session.lastSyncedAt = transcript.fetchedAt;
  if (transcript.branch) session.branch = transcript.branch;
  if (!session.title && transcript.title) session.title = transcript.title;
  await sessions.save(session);
}

async function loadCodexSession({ session, emitUpdate }) {
  if (!session.remoteId) return;
  await emitUpdate({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `Resumed Codex Cloud session \`${session.remoteId}\`.`,
    },
  });
}

export const providers = { codex, claude };
export const loaders = { codex: loadCodexSession, claude: loadClaudeSession };
