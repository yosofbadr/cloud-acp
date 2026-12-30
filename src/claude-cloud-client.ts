import { spawn } from "node:child_process";

const KEEP_CLAUDE_ENV_KEYS = new Set(["CLAUDE_CODE_GIT_BASH_PATH"]);
const DEFAULT_RPC_TIMEOUT_MS = 35_000;
const DEFAULT_MAX_LIST_PAGES = 20;
const DEFAULT_MAX_TRANSCRIPT_PAGES = 50;
const DEFAULT_TRANSCRIPT_PAGE_LIMIT = 1000;
const DEFAULT_PERSISTENT_RPC_IDLE_MS = 120_000;

export function resolveRpcTimeoutMs(env: NodeJS.ProcessEnv = process.env, explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit;
  const raw = env.CLOUD_ACP_RPC_TIMEOUT_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_RPC_TIMEOUT_MS;
}

export interface CloudSessionInfo {
  remoteId: string;
  title: string;
  status: string;
  lifecycleStatus: string | null;
  workerStatus: string | null;
  requiresAction: boolean;
  needsAction: string | null;
  environmentKind: string | null;
  environmentId: string | null;
  repo: string | null;
  branch: string | null;
  model: string | null;
  effort: string | null;
  updatedAt: string | null;
  createdAt: string | null;
  lastEventAt: string | null;
  unread: boolean;
  origin: string | null;
  url: string;
}

export interface ClaudeRpcBaseOptions {
  claudeBin?: string;
  claudeConfigDir?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  rpc?: ClaudeCloudRpcClient;
}

export interface ListCloudSessionsOptions extends ClaudeRpcBaseOptions {
  includeArchived?: boolean;
  includeBridge?: boolean;
  maxPages?: number;
}

export interface GetCloudSessionTranscriptOptions extends ClaudeRpcBaseOptions {
  limit?: number;
  maxPages?: number;
  includeSession?: boolean;
}

export interface ClaudeCloudRpcClient {
  request: (payload: Record<string, unknown>, options?: { timeout?: number; signal?: AbortSignal }) => Promise<unknown>;
  isAlive?: () => boolean;
  close: () => Promise<void>;
}

export interface PersistentClaudeRpcOptions extends Omit<ClaudeRpcBaseOptions, "signal" | "rpc"> {
  idleTimeoutMs?: number;
}

export class CloudControlUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudControlUnsupportedError";
  }
}

export class CloudControlRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudControlRequestError";
  }
}

export class CloudControlTimeoutError extends CloudControlRequestError {
  constructor(message: string) {
    super(message);
    this.name = "CloudControlTimeoutError";
  }
}

function claudeSessionUrl(id: string): string {
  return "https://claude.ai/code/" + id;
}

// Strip parent Claude Code session env vars so the child uses its own stored login cleanly.
export function sanitizeClaudeRpcEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  { claudeConfigDir }: { claudeConfigDir?: string } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper === "CLAUDECODE" || upper.startsWith("ANTHROPIC_")) continue;
    if (upper.startsWith("CLAUDE_") && !KEEP_CLAUDE_ENV_KEYS.has(upper)) continue;
    out[key] = value;
  }
  const configDir = claudeConfigDir ?? baseEnv.CLAUDE_CONFIG_DIR;
  if (configDir) out.CLAUDE_CONFIG_DIR = configDir;
  return out;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optString(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeCloudSession(raw: unknown): CloudSessionInfo {
  if (!isObject(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
    throw new CloudControlUnsupportedError("Cloud session record missing string id");
  }
  const id = raw.id.trim();
  const repoObj = isObject(raw.repository) ? raw.repository : null;
  const repoOwner = repoObj ? optString(repoObj, "owner") : null;
  const repoName = repoObj ? optString(repoObj, "name") : null;
  const repo = repoOwner && repoName ? `${repoOwner}/${repoName}`.toLowerCase() : null;
  const status = optString(raw, "status") ?? "unknown";
  const lifecycleStatus = optString(raw, "lifecycle_status");
  const workerStatus = optString(raw, "worker_status");
  const requiresAction = status === "requires_action" || workerStatus === "requires_action";
  const branch = optString(raw, "current_branch") ?? optString(raw, "branch");
  const lastEventAt = optString(raw, "last_event_at");
  const updatedAt = lastEventAt ?? optString(raw, "updated_at") ?? optString(raw, "created_at");

  return {
    remoteId: id,
    title: optString(raw, "title") ?? "",
    status,
    lifecycleStatus,
    workerStatus,
    requiresAction,
    needsAction: requiresAction && isObject(raw.summary) ? optString(raw.summary, "needs_action") : null,
    environmentKind: optString(raw, "environment_kind"),
    environmentId: optString(raw, "environment_id"),
    repo,
    branch,
    model: optString(raw, "model"),
    effort: optString(raw, "effort_level"),
    updatedAt,
    createdAt: optString(raw, "created_at"),
    lastEventAt,
    unread: Boolean(raw.unread),
    origin: optString(raw, "origin"),
    url: claudeSessionUrl(id),
  };
}

function assertOkBody(body: unknown, subtype: string): Record<string, unknown> {
  if (!isObject(body)) {
    throw new CloudControlUnsupportedError(`${subtype}: expected response object`);
  }
  if (body.status !== "ok") {
    if (typeof body.status !== "string") {
      throw new CloudControlUnsupportedError(`${subtype}: response missing status`);
    }
    const detail = [body.message, body.error, body.reason, body.status].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    throw new CloudControlRequestError(`${subtype}: ${detail || body.status}`);
  }
  return body;
}

function nextCursorOf(body: Record<string, unknown>): string | null {
  const cursor = body.next_cursor;
  return typeof cursor === "string" && cursor.trim() ? cursor.trim() : null;
}

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
}

export async function openClaudeCloudRpc({
  claudeBin = "claude",
  claudeConfigDir,
  env = process.env,
  timeoutMs,
  signal,
}: ClaudeRpcBaseOptions = {}): Promise<ClaudeCloudRpcClient> {
  const effectiveTimeoutMs = resolveRpcTimeoutMs(env, timeoutMs);
  signal?.throwIfAborted();
  const childEnv = sanitizeClaudeRpcEnv(env, { claudeConfigDir });
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
  const child = spawn(claudeBin, args, {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderr = "";
  let closed = false;
  let initialized = false;
  let fatalError: unknown = null;
  let reqSeq = 0;
  const pending = new Map<string, PendingRpcRequest>();

  const killChild = (): void => {
    if (closed) return;
    try { child.stdin.end(); } catch {}
    try { child.kill("SIGTERM"); } catch {}
    setTimeout(() => {
      if (!closed) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }, 3000).unref();
  };

  const failPending = (error: unknown): void => {
    fatalError ??= error;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(error);
    }
  };

  const onAbort = (): void => {
    const err = signal?.reason ?? new Error("Aborted");
    killChild();
    failPending(err);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let newlineIndex: number;
    while ((newlineIndex = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, newlineIndex).trim();
      stdoutBuf = stdoutBuf.slice(newlineIndex + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObject(parsed) || parsed.type !== "control_response" || !isObject(parsed.response)) continue;
      const resp = parsed.response;
      const id = resp.request_id;
      if (typeof id !== "string" || !pending.has(id)) continue;
      const entry = pending.get(id)!;
      pending.delete(id);
      clearTimeout(entry.timer);
      if (resp.subtype === "success") {
        entry.resolve(resp.response ?? {});
      } else {
        const message = typeof resp.error === "string" && resp.error.trim()
          ? resp.error.trim()
          : "Claude control request failed";
        if (/unknown|unsupported|not supported|invalid subtype|unrecognized/i.test(message)) {
          entry.reject(new CloudControlUnsupportedError(message));
        } else {
          entry.reject(new CloudControlRequestError(message));
        }
      }
    }
  });

  const exitPromise = new Promise<void>((resolveExit) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      const wrapped = error?.code === "ENOENT"
        ? new CloudControlUnsupportedError(`Could not find '${claudeBin}' on PATH`)
        : new CloudControlRequestError(error?.message || String(error));
      failPending(wrapped);
      resolveExit();
    });
    child.once("close", (code) => {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ").slice(0, 240);
      const message = `claude control process exited (${code ?? "signal"})${detail ? `: ${detail}` : ""}`;
      // Exiting before initialize succeeds indicates an incompatible CLI; post-init exits are transient.
      failPending(initialized ? new CloudControlRequestError(message) : new CloudControlUnsupportedError(message));
      resolveExit();
    });
  });

  const request = (
    payload: Record<string, unknown>,
    { timeout = effectiveTimeoutMs, signal: reqSignal }: { timeout?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> => {
    if (reqSignal?.aborted) return Promise.reject(reqSignal.reason ?? new Error("Aborted"));
    if (fatalError) return Promise.reject(fatalError);
    if (closed) return Promise.reject(new CloudControlRequestError("claude control process is closed"));
    const id = `cloud-acp-${++reqSeq}`;
    return new Promise((resolvePromise, rejectPromise) => {
      const cleanupReqAbort = (): void => {
        reqSignal?.removeEventListener("abort", onReqAbort);
      };
      const onReqAbort = (): void => {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        rejectPromise(reqSignal?.reason ?? new Error("Aborted"));
      };
      reqSignal?.addEventListener("abort", onReqAbort, { once: true });

      const timer = setTimeout(() => {
        cleanupReqAbort();
        pending.delete(id);
        const err = new CloudControlTimeoutError(
          `claude did not answer ${String(payload.subtype)} within ${Math.round(timeout / 1000)}s`,
        );
        killChild();
        failPending(err);
        rejectPromise(err);
      }, timeout);
      timer.unref();
      pending.set(id, {
        resolve: (value) => {
          cleanupReqAbort();
          resolvePromise(value);
        },
        reject: (reason) => {
          cleanupReqAbort();
          rejectPromise(reason);
        },
        timer,
      });
      try {
        child.stdin.write(JSON.stringify({ type: "control_request", request_id: id, request: payload }) + "\n");
      } catch (error) {
        cleanupReqAbort();
        clearTimeout(timer);
        pending.delete(id);
        rejectPromise(new CloudControlRequestError(error instanceof Error ? error.message : String(error)));
      }
    });
  };

  const close = async (): Promise<void> => {
    signal?.removeEventListener("abort", onAbort);
    if (closed) return;
    try { child.stdin.end(); } catch {}
    await Promise.race([
      exitPromise,
      new Promise<void>((resolveWait) => {
        setTimeout(() => {
          killChild();
          resolveWait();
        }, 1500).unref();
      }),
    ]);
  };

  try {
    await request({ subtype: "initialize" });
    initialized = true;
  } catch (error) {
    await close();
    throw error;
  }

  return { request, isAlive: () => !closed && !fatalError, close };
}

export function createPersistentClaudeRpc({
  claudeBin = "claude",
  claudeConfigDir,
  env = process.env,
  timeoutMs,
  idleTimeoutMs = DEFAULT_PERSISTENT_RPC_IDLE_MS,
}: PersistentClaudeRpcOptions = {}): ClaudeCloudRpcClient {
  let activeClient: ClaudeCloudRpcClient | null = null;
  let opening: Promise<ClaudeCloudRpcClient> | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let inFlight = 0;
  let permanentlyClosed = false;

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleClose = (): void => {
    clearIdleTimer();
    if (!activeClient || inFlight > 0 || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight > 0 || !activeClient) return;
      const toClose = activeClient;
      activeClient = null;
      void toClose.close().catch(() => {});
    }, idleTimeoutMs);
    idleTimer.unref();
  };

  const discardClient = (client: ClaudeCloudRpcClient | null): void => {
    if (client && activeClient === client) {
      activeClient = null;
    }
    if (client) {
      void client.close().catch(() => {});
    }
  };

  const acquire = async (signal?: AbortSignal): Promise<ClaudeCloudRpcClient> => {
    signal?.throwIfAborted();
    if (permanentlyClosed) {
      throw new CloudControlRequestError("persistent claude control client is closed");
    }
    clearIdleTimer();
    if (activeClient && activeClient.isAlive?.() !== false) {
      return activeClient;
    }
    if (activeClient) {
      discardClient(activeClient);
    }
    if (!opening) {
      opening = openClaudeCloudRpc({ claudeBin, claudeConfigDir, env, timeoutMs })
        .then((client) => {
          if (permanentlyClosed) {
            void client.close().catch(() => {});
            throw new CloudControlRequestError("persistent claude control client is closed");
          }
          activeClient = client;
          return client;
        })
        .finally(() => {
          opening = null;
        });
    }
    const client = signal
      ? await new Promise<ClaudeCloudRpcClient>((resolveWait, rejectWait) => {
          if (signal.aborted) {
            rejectWait(signal.reason ?? new Error("Aborted"));
            return;
          }
          const onAbort = (): void => rejectWait(signal.reason ?? new Error("Aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          opening!.then(
            (resolved) => {
              signal.removeEventListener("abort", onAbort);
              resolveWait(resolved);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              rejectWait(err);
            },
          );
        })
      : await opening;
    signal?.throwIfAborted();
    return client;
  };

  const request = async (
    payload: Record<string, unknown>,
    options: { timeout?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> => {
    inFlight += 1;
    clearIdleTimer();
    let client: ClaudeCloudRpcClient | null = null;
    try {
      client = await acquire(options.signal);
      return await client.request(payload, options);
    } catch (error) {
      if (client && client.isAlive?.() === false) {
        discardClient(client);
      }
      throw error;
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      scheduleIdleClose();
    }
  };

  const close = async (): Promise<void> => {
    permanentlyClosed = true;
    clearIdleTimer();
    const pendingOpen = opening;
    const current = activeClient;
    activeClient = null;
    if (current) await current.close().catch(() => {});
    if (pendingOpen) {
      const late = await pendingOpen.catch(() => null);
      if (late && late !== current) await late.close().catch(() => {});
    }
  };

  return {
    request,
    isAlive: () => !permanentlyClosed && Boolean(activeClient && activeClient.isAlive?.() !== false),
    close,
  };
}

export async function listCloudSessions({
  claudeBin = "claude",
  claudeConfigDir,
  env = process.env,
  signal,
  timeoutMs,
  rpc: providedRpc,
  includeArchived = false,
  includeBridge = false,
  maxPages = DEFAULT_MAX_LIST_PAGES,
}: ListCloudSessionsOptions = {}): Promise<CloudSessionInfo[]> {
  const effectiveTimeoutMs = resolveRpcTimeoutMs(env, timeoutMs);
  const rpc = providedRpc ?? await openClaudeCloudRpc({ claudeBin, claudeConfigDir, env, timeoutMs: effectiveTimeoutMs, signal });
  try {
    const rawSessions: unknown[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const body = assertOkBody(
        await rpc.request({
          subtype: "list_cloud_sessions",
          user_initiated: true,
          ...(cursor ? { cursor } : {}),
        }, { timeout: effectiveTimeoutMs, signal }),
        "list_cloud_sessions",
      );
      if (!Array.isArray(body.sessions)) {
        throw new CloudControlUnsupportedError("list_cloud_sessions: expected sessions array");
      }
      rawSessions.push(...body.sessions);
      cursor = nextCursorOf(body);
      if (!cursor) break;
    }

    const seen = new Set<string>();
    const normalized: CloudSessionInfo[] = [];
    for (const row of rawSessions) {
      const session = normalizeCloudSession(row);
      if (seen.has(session.remoteId)) continue;
      seen.add(session.remoteId);
      if (!includeBridge && session.environmentKind === "bridge") continue;
      const isArchived = session.status === "archived" || session.lifecycleStatus === "archived";
      if (!includeArchived && isArchived) continue;
      normalized.push(session);
    }

    return normalized.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  } finally {
    if (!providedRpc) await rpc.close();
  }
}

function decodeSessionDetailResponse(body: unknown, fallbackId: string): CloudSessionInfo {
  const ok = assertOkBody(body, "get_cloud_session");
  const nested = isObject(ok.session) ? ok.session : null;
  const merged = nested
    ? {
        ...nested,
        id: nested.id || fallbackId,
        title: nested.title || ok.title,
        branch: nested.branch || ok.branch,
        environment_kind: nested.environment_kind || ok.environment_kind,
      }
    : { ...ok, id: ok.id || fallbackId };
  return normalizeCloudSession(merged);
}

export async function getCloudSession(
  sessionId: string,
  {
    claudeBin = "claude",
    claudeConfigDir,
    env = process.env,
    signal,
    timeoutMs,
    rpc: providedRpc,
  }: ClaudeRpcBaseOptions = {},
): Promise<CloudSessionInfo> {
  const effectiveTimeoutMs = resolveRpcTimeoutMs(env, timeoutMs);
  const rpc = providedRpc ?? await openClaudeCloudRpc({ claudeBin, claudeConfigDir, env, timeoutMs: effectiveTimeoutMs, signal });
  try {
    const body = await rpc.request({ subtype: "get_cloud_session", session_id: sessionId }, { timeout: effectiveTimeoutMs, signal });
    return decodeSessionDetailResponse(body, sessionId);
  } finally {
    if (!providedRpc) await rpc.close();
  }
}

export async function getCloudSessions(
  sessionIds: Iterable<string>,
  {
    claudeBin = "claude",
    claudeConfigDir,
    env = process.env,
    signal,
    timeoutMs,
    rpc: providedRpc,
  }: ClaudeRpcBaseOptions = {},
): Promise<Map<string, CloudSessionInfo>> {
  const uniqueIds = [...new Set(Array.from(sessionIds, (id) => id.trim()).filter(Boolean))];
  const details = new Map<string, CloudSessionInfo>();
  if (uniqueIds.length === 0) return details;

  const effectiveTimeoutMs = resolveRpcTimeoutMs(env, timeoutMs);
  const rpc = providedRpc ?? await openClaudeCloudRpc({ claudeBin, claudeConfigDir, env, timeoutMs: effectiveTimeoutMs, signal });
  try {
    for (const sessionId of uniqueIds) {
      signal?.throwIfAborted();
      try {
        const body = await rpc.request({ subtype: "get_cloud_session", session_id: sessionId }, { timeout: effectiveTimeoutMs, signal });
        details.set(sessionId, decodeSessionDetailResponse(body, sessionId));
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }
    return details;
  } finally {
    if (!providedRpc) await rpc.close();
  }
}

export async function getCloudSessionTranscript(
  sessionId: string,
  {
    claudeBin = "claude",
    claudeConfigDir,
    env = process.env,
    signal,
    timeoutMs,
    rpc: providedRpc,
    limit = DEFAULT_TRANSCRIPT_PAGE_LIMIT,
    maxPages = DEFAULT_MAX_TRANSCRIPT_PAGES,
    includeSession = true,
  }: GetCloudSessionTranscriptOptions = {},
): Promise<{ session: CloudSessionInfo | null; entries: unknown[] }> {
  const effectiveTimeoutMs = resolveRpcTimeoutMs(env, timeoutMs);
  const rpc = providedRpc ?? await openClaudeCloudRpc({ claudeBin, claudeConfigDir, env, timeoutMs: effectiveTimeoutMs, signal });
  try {
    let session: CloudSessionInfo | null = null;
    if (includeSession) {
      try {
        const detail = await rpc.request({ subtype: "get_cloud_session", session_id: sessionId }, { timeout: effectiveTimeoutMs, signal });
        session = decodeSessionDetailResponse(detail, sessionId);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof CloudControlTimeoutError || error instanceof CloudControlUnsupportedError) throw error;
        if (rpc.isAlive?.() === false) throw error;
      }
    }

    const entries: unknown[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const body = assertOkBody(
        await rpc.request({
          subtype: "get_cloud_session_transcript",
          session_id: sessionId,
          limit,
          ...(cursor ? { cursor } : {}),
        }, { timeout: effectiveTimeoutMs, signal }),
        "get_cloud_session_transcript",
      );
      if (!Array.isArray(body.entries)) {
        throw new CloudControlUnsupportedError("get_cloud_session_transcript: expected entries array");
      }
      entries.push(...body.entries);
      cursor = nextCursorOf(body);
      if (!cursor) break;
    }

    return { session, entries };
  } finally {
    if (!providedRpc) await rpc.close();
  }
}
