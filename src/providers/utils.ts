import { execFile as execFileCallback, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { ClientCapabilities } from "@agentclientprotocol/sdk";
import { isGitRepoWithOrigin, readGitOriginSlug } from "../claude-transcript.js";
import { WorkspaceTrustRequiredError } from "../workspace-trust.js";
import type { NamedOption, ProviderTurn } from "./types.js";

const execFile = promisify(execFileCallback);

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  timedOut: boolean;
}

export async function runCommandStream(
  command: string,
  args: string[],
  turn: ProviderTurn,
  onLine: (line: string) => Promise<void> | void,
  {
    input,
    timeout,
    interrupt = "SIGINT",
    env,
    notFoundHint,
    onOutput,
  }: {
    input?: string;
    timeout?: number;
    interrupt?: NodeJS.Signals;
    env?: NodeJS.ProcessEnv;
    notFoundHint?: string;
    /** Sees output before its line ends. Throwing stops the command. */
    onOutput?: (chunk: string) => void;
  } = {},
): Promise<RunResult> {
  turn.signal.throwIfAborted();
  const child = spawn(command, args, {
    cwd: turn.cwd,
    env,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const stdout = child.stdout!;
  const stderrStream = child.stderr!;

  let stderr = "";
  stderrStream.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);

  let killTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const stop = (): void => {
    if (killTimer) return;
    child.kill(interrupt);
    killTimer = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
  };
  const timeoutTimer = timeout
    ? setTimeout(() => {
        timedOut = true;
        stop();
      }, timeout).unref()
    : undefined;
  turn.signal.addEventListener("abort", stop, { once: true });

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        reject(
          new Error(
            notFoundHint ||
              `Could not find '${command}' on PATH. Install it or set the corresponding CLOUD_ACP_*_BIN variable.`,
          ),
        );
        return;
      }
      reject(error);
    });
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const rejected = new Promise<never>((_, reject) => {
    if (!onOutput) return;
    stdout.setEncoding("utf8").on("data", (chunk: string) => {
      try {
        onOutput(chunk);
      } catch (error) {
        reject(error);
      }
    });
  });
  const read = async (): Promise<void> => {
    const lines = createInterface({ input: stdout, crlfDelay: Infinity });
    for await (const line of lines) await onLine(line);
  };
  try {
    const [{ code, signal }] = await Promise.race([Promise.all([exit, read()]), rejected]);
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

export async function execCommand(
  command: string,
  args: string[],
  {
    cwd,
    env,
    input,
    timeout = 60_000,
    signal,
    notFoundHint,
  }: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeout?: number;
    signal?: AbortSignal;
    notFoundHint?: string;
  } = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-16_000);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);

    let killTimer: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (killTimer) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    };
    const timer = timeout ? setTimeout(stop, timeout).unref() : undefined;
    signal?.addEventListener("abort", stop, { once: true });

    child.once("error", (error: NodeJS.ErrnoException) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (error.code === "ENOENT") {
        rejectPromise(new Error(notFoundHint || `Could not find '${command}' on PATH.`));
        return;
      }
      rejectPromise(error);
    });
    child.once("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (signal?.aborted) {
        rejectPromise(signal.reason ?? new Error("Aborted"));
        return;
      }
      resolvePromise({ code, signal: exitSignal, stdout, stderr });
    });
  });
}

export async function runInteractiveLogin(
  bin: string,
  args: string[],
  notFoundMessage: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  return new Promise<number>((resolveDone) => {
    const child = spawn(bin, args, { stdio: "inherit", env });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT") {
        console.error(notFoundMessage);
      } else {
        console.error(error instanceof Error ? error.message : String(error));
      }
      resolveDone(1);
    });
    child.on("exit", (code, signal) => {
      resolveDone(code ?? (signal ? 1 : 0));
    });
  });
}

export function supportsTerminalAuth(clientCapabilities: ClientCapabilities | undefined): boolean {
  const meta = clientCapabilities?._meta as Record<string, unknown> | undefined;
  return Boolean(clientCapabilities?.auth?.terminal || meta?.["terminal-auth"]);
}

export function parseJson(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function requireSuccess(
  result: RunResult,
  complete: boolean,
  detail: string | undefined,
  label: string,
): void {
  if (result.timedOut) {
    throw new Error(`${label} timed out. Check the cloud session list before retrying.`);
  }
  if (result.code === 0 && complete) return;
  const message = detail || result.stderr || result.signal || `exit code ${result.code}`;
  throw new Error(`${label}: ${message}`);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const networkErrorPattern =
  /timeout of \d+ms exceeded|timed? ?out|ETIMEDOUT|ECONN(?:RESET|REFUSED|ABORTED)|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|network error|fetch failed|could not resolve host|connection (?:reset|refused|closed)|early EOF|status code (?:429|5\d\d)|could not be read right now/i;

export function isNetworkError(error: unknown): boolean {
  if (error instanceof WorkspaceTrustRequiredError) return false;
  if (error instanceof Error && "killed" in error && error.killed === true) return true;
  return networkErrorPattern.test(error instanceof Error ? error.message : String(error));
}

export async function retryNetwork<T>(
  attempt: () => Promise<T>,
  { signal, budgetMs, onRetry }: { signal: AbortSignal; budgetMs: number; onRetry?: (error: unknown) => Promise<T | null> },
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  for (let tries = 0; ; tries += 1) {
    signal.throwIfAborted();
    try {
      return await attempt();
    } catch (error) {
      if (signal.aborted || !isNetworkError(error) || Date.now() >= deadline) throw error;
      await sleep(Math.min(1_000 * 2 ** tries, 15_000), signal);
      const recovered = await onRetry?.(error);
      if (recovered) return recovered;
    }
  }
}

export function sleepInterruptible(
  ms: number,
  signal?: AbortSignal,
): { promise: Promise<void>; wake: () => void } {
  let wakeFn: (() => void) | null = null;
  const promise = new Promise<void>((resolve, reject) => {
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
      reject(signal?.reason ?? new Error("Aborted"));
    };
    wakeFn = finish;
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, wake: () => wakeFn?.() };
}

export function parseNamedEnvOptions(
  rawList: string | undefined,
  singleDefault: string | undefined,
  description: string,
): NamedOption[] {
  const entries = (rawList || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry): NamedOption | null => {
      const [id, ...nameParts] = entry.split("=");
      const cleanId = id.trim();
      const name = nameParts.join("=").trim() || cleanId;
      return cleanId ? { id: cleanId, name, description } : null;
    })
    .filter((item): item is NamedOption => item !== null);
  const seen = new Set(entries.map((item) => item.id));
  const configured = singleDefault?.trim();
  if (configured && configured !== "default" && !seen.has(configured)) {
    return [{ id: configured, name: configured, description }, ...entries];
  }
  return entries;
}

export function firstDescriptiveLine(prompt: string): string {
  const lines = String(prompt || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*`\s-]+/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // Clients open every delegated brief with the same role line, which would give all sessions one name.
  const line = lines.find((candidate) => !/^act as (?:the|an?) .*sub-?agent\b/i.test(candidate)) ?? lines[0] ?? "";
  return line.replace(/^(?:task|goal):\s+/i, "");
}

export function sessionNameFromPrompt(prompt: string): string | null {
  const firstLine = firstDescriptiveLine(prompt);
  if (!firstLine) return null;
  return firstLine.length > 60 ? firstLine.slice(0, 57).trimEnd() + "..." : firstLine;
}

export function watchMinutesFromEnv(env: NodeJS.ProcessEnv): number {
  const minutes = Number(env.CLOUD_ACP_WATCH_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : Infinity;
}

export function pollIntervalMsFromEnv(env: NodeJS.ProcessEnv, defaultMs = 5_000): number {
  const raw = Number(env.CLOUD_ACP_POLL_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.max(raw, 25);
  return defaultMs;
}

export async function checkLocalGitCloudNotice(
  cwd: string,
  providerLabel = "Claude Cloud",
): Promise<string | null> {
  if (!(await isGitRepoWithOrigin(cwd).catch(() => false))) return null;
  const [statusOut, aheadOut] = await Promise.all([
    execFile("git", ["-C", cwd, "status", "--porcelain", "--untracked-files=no"], { timeout: 3_000 })
      .then((r) => r.stdout.trim())
      .catch(() => ""),
    execFile("git", ["-C", cwd, "rev-list", "--count", "@{u}..HEAD"], { timeout: 3_000 })
      .then((r) => Number(r.stdout.trim()) || 0)
      .catch(() => 0),
  ]);
  const dirtyCount = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0;
  if (dirtyCount === 0 && aheadOut === 0) return null;
  const parts: string[] = [];
  if (dirtyCount > 0) parts.push(`${dirtyCount} uncommitted tracked file${dirtyCount === 1 ? "" : "s"}`);
  if (aheadOut > 0) parts.push(`${aheadOut} unpushed commit${aheadOut === 1 ? "" : "s"}`);
  return `*Note: ${providerLabel} clones the pushed remote branch; ${parts.join(" and ")} in this checkout will not be in the VM.*`;
}

export async function resolveRepoAndBranch(
  cwd: string,
): Promise<{ repo: string | null; repoUrl: string | null; branch: string }> {
  const topLevel = await execFile("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5_000 })
    .then((r) => r.stdout.trim())
    .catch(() => cwd);
  const repo = await readGitOriginSlug(topLevel).catch(() => null);
  const branch =
    (await execFile("git", ["-C", topLevel, "branch", "--show-current"], { timeout: 5_000 })
      .then((r) => r.stdout.trim())
      .catch(() => "")) ||
    (await execFile("git", ["-C", topLevel, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { timeout: 5_000 })
      .then((r) => r.stdout.trim().replace(/^origin\//, ""))
      .catch(() => "")) ||
    "main";
  return {
    repo,
    repoUrl: repo ? `https://github.com/${repo}` : null,
    branch,
  };
}

export class HttpApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(label: string, status: number, body: string) {
    const cleanBody = body.trim().slice(0, 600);
    super(`${label} HTTP ${status}${cleanBody ? `: ${cleanBody}` : ""}`);
    this.name = "HttpApiError";
    this.status = status;
    this.body = cleanBody;
  }
}

export async function httpJson<T>(
  url: string,
  {
    method = "GET",
    headers = {},
    body,
    signal,
    timeoutMs = 30_000,
    label = "Cloud API",
  }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
    timeoutMs?: number;
    label?: string;
  } = {},
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const reqHeaders: Record<string, string> = {
    accept: "application/json",
    ...headers,
  };
  let serialized: string | undefined;
  if (body !== undefined) {
    reqHeaders["content-type"] = "application/json";
    serialized = JSON.stringify(body);
  }
  const response = await fetch(url, {
    method,
    headers: reqHeaders,
    body: serialized,
    signal: combinedSignal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new HttpApiError(label, response.status, text);
  }
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} returned non-JSON response (${response.status}): ${text.slice(0, 200)}`);
  }
}

export async function probeBinaryVersion(
  bin: string,
  args: string[] = ["--version"],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout } = await execFile(bin, args, { env, timeout: 5_000 });
    return { ok: true, output: stdout.trim().split(/\r?\n/)[0] || "installed" };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, output: err.code === "ENOENT" ? "not found" : message };
  }
}
