import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import {
  claudeLink,
  claudeSessionIdPattern,
  emitTranscriptEvents,
  fetchClaudeTranscript,
  isGitRepoWithOrigin,
} from "./claude-transcript.mjs";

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

async function fetchAndEmitDelta(turn, env, {
  resetCursor = false,
  headerVerb = null,
  emitEmptyNote = false,
  suppressUserPrompt,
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
    });
  } else if (emitEmptyNote) {
    await turn.emit(`No new events in Claude Cloud yet. ${claudeLink(turn.remoteId)}`);
  }

  await turn.updateSession?.({
    branch: transcript.branch ?? turn.session.branch,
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
  const pollMs = Math.max(Number(env.CLOUD_ACP_POLL_MS || 20_000), 50);
  const deadline = Date.now() + Math.min(Math.max(maxMinutes, 0.05), 60) * 60_000;
  let emittedHeader = !headerVerb;
  let stableCompletePolls = 0;
  let consecutiveErrors = 0;
  let promptSuppressed = false;
  let sawNewEvent = !requireNewEvent;
  let firstPoll = true;

  while (true) {
    turn.signal.throwIfAborted();
    try {
      const { transcript, delta } = await fetchAndEmitDelta(turn, env, {
        resetCursor: firstPoll && resetCursor,
        headerVerb: emittedHeader ? null : headerVerb,
        emitEmptyNote: false,
        suppressUserPrompt: promptSuppressed ? undefined : suppressUserPrompt,
      });
      firstPoll = false;
      emittedHeader = true;
      consecutiveErrors = 0;
      if (delta.length > 0) sawNewEvent = true;
      if (delta.some((event) => event.kind === "user")) promptSuppressed = true;

      const hasEnoughEvents = sawNewEvent && transcript.events.length > 0;
      const readyToFinish = hasEnoughEvents && transcript.turnComplete;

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
      consecutiveErrors += 1;
      // Newly created cloud VMs can take a few seconds before teleport sees them.
      if (consecutiveErrors >= 3 || Date.now() >= deadline) throw error;
    }

    if (Date.now() >= deadline) {
      await turn.emit(`\nStill running in Claude Cloud — send \`/watch\` to keep following. ${claudeLink(turn.remoteId)}`);
      return { settled: false };
    }
    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 0)), turn.signal);
  }
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function launchCloudPtyCommand(binary, prompt) {
  const taskArg = "Task:\n" + prompt;
  if (process.platform === "darwin") {
    return { command: "/usr/bin/script", args: ["-q", "/dev/null", binary, "--cloud", taskArg] };
  }
  if (process.platform === "linux") {
    return { command: "script", args: ["-qec", `${shellQuote(binary)} --cloud ${shellQuote(taskArg)}`, "/dev/null"] };
  }
  throw new Error("Starting Claude Cloud sessions requires macOS or Linux in this version");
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

  const pty = launchCloudPtyCommand(binary, turn.prompt);
  let sessionId;
  let output = "";
  const result = await run(
    pty.command,
    pty.args,
    turn,
    async (line) => {
      const clean = stripVTControlCharacters(line).trim();
      if (!sessionId && /Quick\s*safety\s*check/i.test(clean)) {
        throw new Error("Claude Code requires workspace trust. Open Claude Code in this checkout and review its trust prompt before retrying.");
      }
      output = (output + "\n" + clean).slice(-4000);
      const id = clean.match(claudeSessionIdInOutput)?.[1];
      if (!sessionId && id) {
        await turn.remember(id);
        sessionId = id;
        turn.remoteId = id;
        await turn.emit("Started a Claude Cloud session. " + claudeLink(id));
      }
    },
    { timeout: 120_000, interrupt: "SIGTERM" },
  );
  requireSuccess(result, Boolean(sessionId), output.trim(), "Claude Cloud launch");

  const canPoll = env.CLOUD_ACP_WAIT_REPLY !== "0" && (await isGitRepoWithOrigin(turn.cwd));
  if (canPoll) {
    await turn.emit("\n\n");
    await watchClaudeUntilDone(turn, env, {
      requireNewEvent: false,
      resetCursor: true,
      suppressUserPrompt: "Task:\n" + turn.prompt,
    });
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
