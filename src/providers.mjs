import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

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
    child.once("error", reject);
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

const claudeSessionIdPattern = /^(?:session|cse)_[A-Za-z0-9]+$/;
const claudeSessionIdInOutput = /(?:https:\/\/claude\.ai\/code\/|Session ID:\s*|--teleport\s+)((?:session|cse)_[A-Za-z0-9]+)\b/;

function claudeLink(sessionId) {
  return "https://claude.ai/code/" + sessionId;
}

async function claude(turn, env) {
  const binary = env.CLOUD_ACP_CLAUDE_BIN || "claude";
  if (turn.remoteId) {
    if (!claudeSessionIdPattern.test(turn.remoteId)) throw new Error("Invalid Claude Cloud session ID");
    let response;
    const result = await run(
      binary,
      ["-p", "--cloud", turn.remoteId, "--output-format", "json"],
      turn,
      (line) => { response = parseJson(line) ?? response; },
      { timeout: 120_000, input: turn.prompt },
    );
    requireSuccess(result, response?.ok === true && response.session_id === turn.remoteId, response?.error, "Claude Cloud follow-up");
    await turn.emit("Follow-up queued in Claude Cloud. " + claudeLink(turn.remoteId));
    return;
  }

  if (process.platform !== "darwin") throw new Error("Starting Claude Cloud sessions requires macOS in this version");

  let sessionId;
  let output = "";
  const result = await run(
    "/usr/bin/script",
    ["-q", "/dev/null", binary, "--cloud", "Task:\n" + turn.prompt],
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
        await turn.emit("Started a Claude Cloud session. " + claudeLink(id));
      }
    },
    { timeout: 120_000, interrupt: "SIGTERM" },
  );
  requireSuccess(result, Boolean(sessionId), output.trim(), "Claude Cloud launch");
}

export const providers = { codex, claude };
