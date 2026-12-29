import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  CloudControlRequestError,
  CloudControlTimeoutError,
  CloudControlUnsupportedError,
  createPersistentClaudeRpc,
  getCloudSession,
  getCloudSessionTranscript,
  listCloudSessions,
  resolveRpcTimeoutMs,
  type CloudSessionInfo,
} from "./claude-cloud-client.js";
import { parseRepoSlug } from "./claude-transcript.js";

export const DEFAULT_RELAY_HOST = "127.0.0.1";
export const DEFAULT_RELAY_PORT = 47891;
const DEFAULT_PERMISSION_TIMEOUT_MS = 520_000;
const NO_SUBSCRIBER_GRACE_MS = 2_500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_BUFFERED_EVENTS_PER_SESSION = 200;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export interface RelayEvent {
  id: string;
  receivedAt: string;
  hookEvent: string | null;
  vmSessionId: string | null;
  remoteId: string | null;
  repo: string | null;
  branch: string | null;
  baseRef: string | null;
  cwd: string | null;
  model: string | null;
  permissionMode: string | null;
  toolName: string | null;
  toolInput: unknown;
  toolUseId: string | null;
  toolResponse: unknown;
  toolError: string | null;
  isInterrupt: boolean;
  permissionSuggestions: unknown[] | null;
  lastAssistantMessage: string | null;
  prompt: string | null;
  notificationType: string | null;
  title: string | null;
  message: string | null;
}

export interface RelayPermissionRequest extends RelayEvent {
  requestId: string;
}

export interface RelaySubscriberMatch {
  all?: boolean;
  repo?: string | null;
  branch?: string | null;
  vmSessionId?: string | null;
  remoteId?: string | null;
}

export interface KnownRelaySession {
  vmSessionId: string;
  remoteId: string | null;
  repo: string | null;
  branch: string | null;
  baseRef: string | null;
  lastEvent: string | null;
  lastSeenMs: number;
}

export interface RelayServerOptions {
  secret: string;
  permissionTimeoutMs?: number;
  noSubscriberGraceMs?: number;
  claudeBin?: string;
  claudeConfigDir?: string;
  env?: NodeJS.ProcessEnv;
  rpcIdleTimeoutMs?: number;
}

export interface RelayServerHandle {
  server: Server;
  closeAll: () => void;
  getStats: () => { subscribers: number; pendingPermissions: number; sessions: number; rpcActive: boolean };
}

export type RelayCloudRpcRequest =
  | {
      action: "list_sessions";
      includeArchived?: boolean;
      includeBridge?: boolean;
      maxPages?: number;
      timeoutMs?: number;
      claudeBin?: string;
      claudeConfigDir?: string | null;
    }
  | {
      action: "get_session";
      sessionId: string;
      timeoutMs?: number;
      claudeBin?: string;
      claudeConfigDir?: string | null;
    }
  | {
      action: "get_transcript";
      sessionId: string;
      limit?: number;
      maxPages?: number;
      includeSession?: boolean;
      timeoutMs?: number;
      claudeBin?: string;
      claudeConfigDir?: string | null;
    };

export interface RelayCloudRpcOptions {
  relayUrl?: string;
  secret?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface RelayClientOptions {
  relayUrl?: string;
  secret?: string;
  match?: RelaySubscriberMatch;
  onEvent?: (event: RelayEvent) => void | Promise<void>;
  onPermissionRequest?: (req: RelayPermissionRequest) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface RelayClient {
  subscriberId: string;
  updateMatch: (patch: Partial<RelaySubscriberMatch>) => Promise<boolean>;
  decide: (
    requestId: string,
    decision: "allow" | "deny" | "fallback",
    options?: { updatedPermissions?: unknown[]; message?: string },
  ) => Promise<boolean>;
  close: () => Promise<void>;
}

interface RelaySubscriber {
  id: string;
  res: ServerResponse;
  match: RelaySubscriberMatch;
  sentEventIds: Set<string>;
}

interface PendingPermission {
  requestId: string;
  event: RelayEvent;
  res: ServerResponse;
  deliveredTo: Set<string>;
  graceTimer: NodeJS.Timeout | null;
  timeoutTimer: NodeJS.Timeout | null;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function defaultRelayStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLOUD_ACP_STATE_DIR || join(homedir(), ".cloud-acp");
}

export function relaySecretPath(stateRoot = defaultRelayStateRoot()): string {
  return join(stateRoot, "relay-secret");
}

export async function readRelaySecret(
  stateRoot = defaultRelayStateRoot(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (typeof env.CLOUD_ACP_HOOK_SECRET === "string" && env.CLOUD_ACP_HOOK_SECRET.trim()) {
    return env.CLOUD_ACP_HOOK_SECRET.trim();
  }
  const raw = await readFile(relaySecretPath(stateRoot), "utf8").catch(() => "");
  return raw.trim() || null;
}

export async function loadOrCreateRelaySecret(
  stateRoot = defaultRelayStateRoot(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const existing = await readRelaySecret(stateRoot, env);
  if (existing) return existing;
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const generated = randomBytes(32).toString("hex");
  const destination = relaySecretPath(stateRoot);
  try {
    await writeFile(destination, generated + "\n", { mode: 0o600, flag: "wx" });
    return generated;
  } catch (error) {
    if (isErrnoException(error) && error.code === "EEXIST") {
      return (await readFile(destination, "utf8")).trim();
    }
    throw error;
  }
}

function secretsMatch(provided: unknown, expected: unknown): boolean {
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function isDirectLocalRequest(req: IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  // Reject proxied tunnel requests (Tailscale Funnel, Cloudflare Tunnel, etc.) on internal routes.
  for (const header of [
    "x-forwarded-for",
    "x-forwarded-host",
    "forwarded",
    "cf-connecting-ip",
    "tailscale-user-login",
  ]) {
    if (req.headers[header]) return false;
  }
  return true;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Payload too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return asRecord(JSON.parse(text));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function normalizeHookPayload(raw: Record<string, unknown>, fallbackEvent: string | null = null): RelayEvent {
  const input = raw.input && typeof raw.input === "object" && !Array.isArray(raw.input)
    ? asRecord(raw.input)
    : raw;
  const repo = parseRepoSlug(
    typeof raw.repo === "string" ? raw.repo : (typeof raw.remote === "string" ? raw.remote : ""),
  );
  const branch = typeof raw.branch === "string" && raw.branch.trim()
    ? raw.branch.trim()
    : (typeof raw.baseRef === "string" && raw.baseRef.trim() ? raw.baseRef.trim() : null);
  const baseRef = typeof raw.baseRef === "string" && raw.baseRef.trim() ? raw.baseRef.trim() : null;
  const vmSessionId = typeof input.session_id === "string" && input.session_id.trim()
    ? input.session_id.trim()
    : (typeof raw.vmSessionId === "string" ? raw.vmSessionId.trim() : null);
  const remoteId = typeof raw.remoteId === "string" && raw.remoteId.trim() ? raw.remoteId.trim() : null;
  const hookEvent = typeof input.hook_event_name === "string"
    ? input.hook_event_name
    : (typeof raw.hookEvent === "string" ? raw.hookEvent : fallbackEvent);

  return {
    id: randomUUID(),
    receivedAt: new Date().toISOString(),
    hookEvent,
    vmSessionId,
    remoteId,
    repo,
    branch,
    baseRef,
    cwd: typeof input.cwd === "string" ? input.cwd : null,
    model: typeof input.model === "string" ? input.model : null,
    permissionMode: typeof input.permission_mode === "string" ? input.permission_mode : null,
    toolName: typeof input.tool_name === "string" ? input.tool_name : null,
    toolInput: input.tool_input ?? null,
    toolUseId: typeof input.tool_use_id === "string" ? input.tool_use_id : null,
    toolResponse: input.tool_response ?? null,
    toolError: typeof input.error === "string" ? input.error : null,
    isInterrupt: Boolean(input.is_interrupt),
    permissionSuggestions: Array.isArray(input.permission_suggestions) ? input.permission_suggestions : null,
    lastAssistantMessage: typeof input.last_assistant_message === "string" ? input.last_assistant_message : null,
    prompt: typeof input.prompt === "string" ? input.prompt : null,
    notificationType: typeof input.notification_type === "string" ? input.notification_type : null,
    title: typeof input.title === "string" ? input.title : null,
    message: typeof input.message === "string" ? input.message : null,
  };
}

export function eventMatchesSubscriber(
  event: RelayEvent,
  match: RelaySubscriberMatch | null | undefined,
  knownSessions?: Map<string, KnownRelaySession>,
): boolean {
  if (!match) return false;
  if (match.all === true) return true;
  if (match.remoteId && event.remoteId && match.remoteId === event.remoteId) return true;
  if (match.vmSessionId && event.vmSessionId && match.vmSessionId === event.vmSessionId) return true;

  const known = event.vmSessionId ? knownSessions?.get(event.vmSessionId) : null;
  const repo = event.repo || known?.repo || null;
  const branches = new Set([event.branch, event.baseRef, known?.branch, known?.baseRef].filter(Boolean));
  if (match.repo && repo && match.repo.toLowerCase() !== repo.toLowerCase()) {
    return false;
  }
  if (match.branch && branches.has(match.branch)) {
    return !match.repo || !repo || match.repo.toLowerCase() === repo.toLowerCase();
  }
  return false;
}

function writeSse(res: ServerResponse, eventName: string, data: unknown): boolean {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function isCompatibleClaudeBin(requested: string | undefined, configured: string): boolean {
  if (!requested || requested === configured) return true;
  // Treat bare "claude" and an absolute ".../claude" binary path as equivalent,
  // while rejecting custom binaries (such as test fixtures) so they stay isolated.
  return basename(requested) === "claude" && basename(configured) === "claude";
}

function classifyRpcError(error: unknown): { status: number; errorKind: "unsupported" | "timeout" | "request"; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CloudControlUnsupportedError) {
    return { status: 501, errorKind: "unsupported", message };
  }
  if (error instanceof CloudControlTimeoutError) {
    return { status: 504, errorKind: "timeout", message };
  }
  return { status: 502, errorKind: "request", message };
}

export function createRelayServer({
  secret,
  permissionTimeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
  noSubscriberGraceMs = NO_SUBSCRIBER_GRACE_MS,
  claudeBin,
  claudeConfigDir,
  env = process.env,
  rpcIdleTimeoutMs = 120_000,
}: RelayServerOptions): RelayServerHandle {
  if (!secret) throw new Error("Relay server requires a non-empty secret");

  const configuredClaudeBin = claudeBin || env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const configuredClaudeConfigDir = claudeConfigDir ?? env.CLAUDE_CONFIG_DIR ?? null;
  const sharedRpc = createPersistentClaudeRpc({
    claudeBin: configuredClaudeBin,
    claudeConfigDir: configuredClaudeConfigDir || undefined,
    env,
    idleTimeoutMs: rpcIdleTimeoutMs,
  });
  const inFlightRpc = new Map<string, Promise<unknown>>();

  const subscribers = new Map<string, RelaySubscriber>();
  const pendingPermissions = new Map<string, PendingPermission>();
  const knownSessions = new Map<string, KnownRelaySession>();
  const eventBuffers = new Map<string, RelayEvent[]>();

  function pruneOldSessions(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, meta] of knownSessions.entries()) {
      if (meta.lastSeenMs < cutoff) {
        knownSessions.delete(id);
        eventBuffers.delete(id);
      }
    }
  }

  function rememberSession(event: RelayEvent): void {
    if (!event.vmSessionId) return;
    const prev = knownSessions.get(event.vmSessionId);
    knownSessions.set(event.vmSessionId, {
      vmSessionId: event.vmSessionId,
      remoteId: event.remoteId || prev?.remoteId || null,
      repo: event.repo || prev?.repo || null,
      branch: event.branch || prev?.branch || null,
      baseRef: event.baseRef || prev?.baseRef || null,
      lastEvent: event.hookEvent || prev?.lastEvent || null,
      lastSeenMs: Date.now(),
    });
    const list = eventBuffers.get(event.vmSessionId) || [];
    list.push(event);
    if (list.length > MAX_BUFFERED_EVENTS_PER_SESSION) {
      list.splice(0, list.length - MAX_BUFFERED_EVENTS_PER_SESSION);
    }
    eventBuffers.set(event.vmSessionId, list);
  }

  function matchingSubscribers(event: RelayEvent): RelaySubscriber[] {
    const matched: RelaySubscriber[] = [];
    for (const sub of subscribers.values()) {
      if (eventMatchesSubscriber(event, sub.match, knownSessions)) {
        matched.push(sub);
      }
    }
    return matched;
  }

  function resolvePermission(requestId: string, responseBody: unknown): boolean {
    const pending = pendingPermissions.get(requestId);
    if (!pending) return false;
    pendingPermissions.delete(requestId);
    if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
    if (pending.graceTimer) clearTimeout(pending.graceTimer);
    sendJson(pending.res, 200, responseBody);
    return true;
  }

  function deliverPendingPermissionsTo(sub: RelaySubscriber): void {
    for (const pending of pendingPermissions.values()) {
      if (pending.deliveredTo.has(sub.id)) continue;
      if (!eventMatchesSubscriber(pending.event, sub.match, knownSessions)) continue;
      pending.deliveredTo.add(sub.id);
      if (pending.graceTimer) clearTimeout(pending.graceTimer);
      writeSse(sub.res, "permission_request", {
        requestId: pending.requestId,
        ...pending.event,
      });
    }
  }

  function replayBufferedEventsTo(sub: RelaySubscriber): void {
    for (const list of eventBuffers.values()) {
      for (const event of list) {
        if (sub.sentEventIds.has(event.id)) continue;
        if (!eventMatchesSubscriber(event, sub.match, knownSessions)) continue;
        sub.sentEventIds.add(event.id);
        writeSse(sub.res, "hook_event", event);
      }
    }
  }

  function checkHookAuth(req: IncomingMessage): boolean {
    const auth = req.headers.authorization || "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    return secretsMatch(provided, secret);
  }

  function checkLocalAuth(req: IncomingMessage): boolean {
    if (!isDirectLocalRequest(req)) return false;
    const provided = typeof req.headers["x-cloud-acp-secret"] === "string"
      ? req.headers["x-cloud-acp-secret"].trim()
      : "";
    return secretsMatch(provided, secret);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const path = url.pathname;

    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && path === "/hook/event") {
      if (!checkHookAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let raw: Record<string, unknown>;
      try {
        raw = await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      pruneOldSessions();
      const event = normalizeHookPayload(raw, "Event");
      rememberSession(event);
      for (const sub of matchingSubscribers(event)) {
        sub.sentEventIds.add(event.id);
        writeSse(sub.res, "hook_event", event);
      }
      sendJson(res, 200, {});
      return;
    }

    if (req.method === "POST" && path === "/hook/permission") {
      if (!checkHookAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let raw: Record<string, unknown>;
      try {
        raw = await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      pruneOldSessions();
      const event = normalizeHookPayload(raw, "PermissionRequest");
      rememberSession(event);

      const requestId = randomUUID();
      const matched = matchingSubscribers(event);
      const pending: PendingPermission = {
        requestId,
        event,
        res,
        deliveredTo: new Set(),
        graceTimer: null,
        timeoutTimer: null,
      };
      pendingPermissions.set(requestId, pending);

      req.once("close", () => {
        if (!res.writableEnded) {
          pendingPermissions.delete(requestId);
          if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
          if (pending.graceTimer) clearTimeout(pending.graceTimer);
        }
      });

      pending.timeoutTimer = setTimeout(() => {
        resolvePermission(requestId, {});
      }, permissionTimeoutMs).unref();

      if (matched.length > 0) {
        for (const sub of matched) {
          pending.deliveredTo.add(sub.id);
          writeSse(sub.res, "permission_request", { requestId, ...event });
        }
      } else {
        // Fall back promptly to claude.ai/code if no local ACP client is watching this session.
        pending.graceTimer = setTimeout(() => {
          if (pending.deliveredTo.size === 0) {
            resolvePermission(requestId, {});
          }
        }, noSubscriberGraceMs).unref();
      }
      return;
    }

    if (path.startsWith("/internal/")) {
      if (!checkLocalAuth(req)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      if (req.method === "GET" && path === "/internal/status") {
        pruneOldSessions();
        sendJson(res, 200, {
          ok: true,
          subscribers: subscribers.size,
          pendingPermissions: pendingPermissions.size,
          sessions: [...knownSessions.values()],
          cloudRpc: true,
          rpcActive: Boolean(sharedRpc.isAlive?.()),
        });
        return;
      }

      if (req.method === "POST" && path === "/internal/cloud-rpc") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        const requestedBin = typeof body.claudeBin === "string" && body.claudeBin.trim() ? body.claudeBin.trim() : undefined;
        const requestedConfigDir = typeof body.claudeConfigDir === "string" && body.claudeConfigDir.trim()
          ? body.claudeConfigDir.trim()
          : null;
        if (!isCompatibleClaudeBin(requestedBin, configuredClaudeBin)) {
          sendJson(res, 421, { ok: false, skipped: "bin_mismatch" });
          return;
        }
        if (requestedConfigDir !== configuredClaudeConfigDir) {
          sendJson(res, 421, { ok: false, skipped: "config_mismatch" });
          return;
        }

        const action = typeof body.action === "string" ? body.action : "";
        const timeoutMs = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
          ? body.timeoutMs
          : resolveRpcTimeoutMs(env);

        const runCoalesced = async (key: string, fn: () => Promise<unknown>): Promise<unknown> => {
          const existing = inFlightRpc.get(key);
          if (existing) return existing;
          const promise = fn().finally(() => {
            if (inFlightRpc.get(key) === promise) inFlightRpc.delete(key);
          });
          inFlightRpc.set(key, promise);
          return promise;
        };

        try {
          let result: unknown;
          if (action === "list_sessions") {
            const includeArchived = Boolean(body.includeArchived);
            const includeBridge = Boolean(body.includeBridge);
            const maxPages = typeof body.maxPages === "number" && body.maxPages > 0 ? body.maxPages : undefined;
            const key = JSON.stringify({ action, includeArchived, includeBridge, maxPages });
            result = await runCoalesced(key, () => listCloudSessions({
              claudeBin: configuredClaudeBin,
              claudeConfigDir: configuredClaudeConfigDir || undefined,
              env,
              timeoutMs,
              rpc: sharedRpc,
              includeArchived,
              includeBridge,
              ...(maxPages ? { maxPages } : {}),
            }));
          } else if (action === "get_session") {
            const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
            if (!sessionId) {
              sendJson(res, 400, { error: "Missing sessionId" });
              return;
            }
            const key = JSON.stringify({ action, sessionId });
            result = await runCoalesced(key, () => getCloudSession(sessionId, {
              claudeBin: configuredClaudeBin,
              claudeConfigDir: configuredClaudeConfigDir || undefined,
              env,
              timeoutMs,
              rpc: sharedRpc,
            }));
          } else if (action === "get_transcript") {
            const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
            if (!sessionId) {
              sendJson(res, 400, { error: "Missing sessionId" });
              return;
            }
            const limit = typeof body.limit === "number" && body.limit > 0 ? body.limit : undefined;
            const maxPages = typeof body.maxPages === "number" && body.maxPages > 0 ? body.maxPages : undefined;
            const includeSession = body.includeSession !== false;
            const key = JSON.stringify({ action, sessionId, limit, maxPages, includeSession });
            result = await runCoalesced(key, () => getCloudSessionTranscript(sessionId, {
              claudeBin: configuredClaudeBin,
              claudeConfigDir: configuredClaudeConfigDir || undefined,
              env,
              timeoutMs,
              rpc: sharedRpc,
              includeSession,
              ...(limit ? { limit } : {}),
              ...(maxPages ? { maxPages } : {}),
            }));
          } else {
            sendJson(res, 400, { error: `Unknown cloud-rpc action: ${action}` });
            return;
          }
          sendJson(res, 200, { ok: true, result });
        } catch (error) {
          const { status, errorKind, message } = classifyRpcError(error);
          sendJson(res, status, { ok: false, errorKind, error: message });
        }
        return;
      }

      if (req.method === "GET" && path === "/internal/stream") {
        const subscriberId = url.searchParams.get("subscriberId") || randomUUID();
        const match: RelaySubscriberMatch = {
          all: url.searchParams.get("all") === "1",
          repo: parseRepoSlug(url.searchParams.get("repo") || "") || null,
          branch: url.searchParams.get("branch") || null,
          vmSessionId: url.searchParams.get("vmSessionId") || null,
          remoteId: url.searchParams.get("remoteId") || null,
        };
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        const sub: RelaySubscriber = { id: subscriberId, res, match, sentEventIds: new Set() };
        subscribers.set(subscriberId, sub);
        writeSse(res, "ready", { subscriberId });

        if (url.searchParams.get("replay") !== "0") {
          replayBufferedEventsTo(sub);
        }
        deliverPendingPermissionsTo(sub);

        const heartbeat = setInterval(() => {
          if (!writeSse(res, "ping", { t: Date.now() })) {
            clearInterval(heartbeat);
            subscribers.delete(subscriberId);
          }
        }, 20_000).unref();

        req.once("close", () => {
          clearInterval(heartbeat);
          subscribers.delete(subscriberId);
          // Release any pending permission that was only delivered to this now-gone subscriber.
          for (const pending of [...pendingPermissions.values()]) {
            pending.deliveredTo.delete(subscriberId);
            if (pending.deliveredTo.size === 0 && matchingSubscribers(pending.event).length === 0) {
              resolvePermission(pending.requestId, {});
            }
          }
        });
        return;
      }

      if (req.method === "POST" && path === "/internal/watch") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        const subscriberId = typeof body.subscriberId === "string" ? body.subscriberId : "";
        const sub = subscribers.get(subscriberId);
        if (!sub) {
          sendJson(res, 404, { error: "Subscriber not found" });
          return;
        }
        if (typeof body.repo === "string") sub.match.repo = parseRepoSlug(body.repo) || null;
        if (typeof body.branch === "string" && body.branch) sub.match.branch = body.branch;
        if (typeof body.vmSessionId === "string" && body.vmSessionId) sub.match.vmSessionId = body.vmSessionId;
        if (typeof body.remoteId === "string" && body.remoteId) sub.match.remoteId = body.remoteId;
        replayBufferedEventsTo(sub);
        deliverPendingPermissionsTo(sub);
        sendJson(res, 200, { ok: true, match: sub.match });
        return;
      }

      if (req.method === "POST" && path === "/internal/decide") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        const requestId = typeof body.requestId === "string" ? body.requestId : "";
        const decision = typeof body.decision === "string" ? body.decision : "";
        const updatedPermissions = body.updatedPermissions;
        const message = body.message;
        if (!requestId || !pendingPermissions.has(requestId)) {
          sendJson(res, 404, { error: "Pending permission not found" });
          return;
        }
        if (decision === "allow") {
          const decisionObj: Record<string, unknown> = { behavior: "allow" };
          if (Array.isArray(updatedPermissions) && updatedPermissions.length > 0) {
            decisionObj.updatedPermissions = updatedPermissions;
          }
          resolvePermission(requestId, {
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision: decisionObj,
            },
          });
        } else if (decision === "deny") {
          resolvePermission(requestId, {
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision: {
                behavior: "deny",
                message: typeof message === "string" && message ? message : "Denied in ACP client.",
              },
            },
          });
        } else {
          resolvePermission(requestId, {});
        }
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  });

  const closeAll = (): void => {
    void sharedRpc.close().catch(() => {});
    for (const requestId of [...pendingPermissions.keys()]) {
      resolvePermission(requestId, {});
    }
    for (const sub of subscribers.values()) {
      try { sub.res.end(); } catch {}
    }
    subscribers.clear();
  };

  return {
    server,
    closeAll,
    getStats: () => ({
      subscribers: subscribers.size,
      pendingPermissions: pendingPermissions.size,
      sessions: knownSessions.size,
      rpcActive: Boolean(sharedRpc.isAlive?.()),
    }),
  };
}

export async function callRelayCloudRpc<T = unknown>(
  request: RelayCloudRpcRequest,
  { relayUrl, secret, env = process.env, signal }: RelayCloudRpcOptions = {},
): Promise<T | null> {
  if (env.CLOUD_ACP_DISABLE_RELAY === "1") return null;
  const resolvedSecret = secret ?? (await readRelaySecret(defaultRelayStateRoot(env), env));
  if (!resolvedSecret) return null;
  const port = Number(env.CLOUD_ACP_RELAY_PORT || DEFAULT_RELAY_PORT);
  const base = (relayUrl || env.CLOUD_ACP_RELAY_URL || `http://${DEFAULT_RELAY_HOST}:${port}`).replace(/\/+$/, "");

  const rpcTimeoutMs = resolveRpcTimeoutMs(env, request.timeoutMs);
  const httpTimeoutMs = rpcTimeoutMs + 10_000;
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new CloudControlTimeoutError(`relay cloud-rpc timed out after ${Math.round(httpTimeoutMs / 1000)}s`)), httpTimeoutMs);
  timer.unref();

  let response: Response;
  try {
    response = await fetch(`${base}/internal/cloud-rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cloud-acp-secret": resolvedSecret,
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (controller.signal.aborted && controller.signal.reason instanceof CloudControlTimeoutError) {
      throw controller.signal.reason;
    }
    // Relay is unreachable or refused connection; caller falls back to local RPC.
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  // Older relay without /internal/cloud-rpc, auth mismatch, or bin/config mismatch -> use local RPC.
  if (response.status === 404 || response.status === 403 || response.status === 421) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(await response.json());
  } catch {
    return null;
  }

  if (response.ok && parsed.ok === true) {
    return parsed.result as T;
  }

  const message = typeof parsed.error === "string" && parsed.error.trim()
    ? parsed.error.trim()
    : `Relay cloud-rpc failed (HTTP ${response.status})`;
  if (parsed.errorKind === "unsupported" || response.status === 501) {
    throw new CloudControlUnsupportedError(message);
  }
  if (parsed.errorKind === "timeout" || response.status === 504) {
    throw new CloudControlTimeoutError(message);
  }
  throw new CloudControlRequestError(message);
}

export async function relayGetCloudSessionTranscript(
  sessionId: string,
  options: {
    claudeBin?: string;
    claudeConfigDir?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    limit?: number;
    maxPages?: number;
    includeSession?: boolean;
    relayUrl?: string;
    secret?: string;
  } = {},
): Promise<{ session: CloudSessionInfo | null; entries: unknown[] } | null> {
  return callRelayCloudRpc<{ session: CloudSessionInfo | null; entries: unknown[] }>(
    {
      action: "get_transcript",
      sessionId,
      claudeBin: options.claudeBin,
      claudeConfigDir: options.claudeConfigDir ?? options.env?.CLAUDE_CONFIG_DIR ?? null,
      timeoutMs: options.timeoutMs,
      limit: options.limit,
      maxPages: options.maxPages,
      includeSession: options.includeSession,
    },
    {
      relayUrl: options.relayUrl,
      secret: options.secret,
      env: options.env,
      signal: options.signal,
    },
  );
}

export async function connectRelayClient({
  relayUrl,
  secret,
  match = {},
  onEvent,
  onPermissionRequest,
  signal,
}: RelayClientOptions = {}): Promise<RelayClient | null> {
  if (!relayUrl || !secret) return null;

  const base = relayUrl.replace(/\/+$/, "");
  const subscriberId = randomUUID();
  const params = new URLSearchParams({ subscriberId, replay: "1" });
  if (match.repo) params.set("repo", match.repo);
  if (match.branch) params.set("branch", match.branch);
  if (match.vmSessionId) params.set("vmSessionId", match.vmSessionId);
  if (match.remoteId) params.set("remoteId", match.remoteId);

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  try {
    const connectTimer = setTimeout(() => controller.abort(new Error("Relay connect timeout")), 2500);
    try {
      response = await fetch(`${base}/internal/stream?${params.toString()}`, {
        headers: { "x-cloud-acp-secret": secret },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(connectTimer);
    }
  } catch {
    signal?.removeEventListener("abort", onAbort);
    return null;
  }

  if (!response.ok || !response.body) {
    signal?.removeEventListener("abort", onAbort);
    return null;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let closed = false;

  const dispatchFrame = (frameText: string): void => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of frameText.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let data: unknown;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    if (eventName === "hook_event") {
      Promise.resolve(onEvent?.(data as RelayEvent)).catch(() => {});
    } else if (eventName === "permission_request") {
      Promise.resolve(onPermissionRequest?.(data as RelayPermissionRequest)).catch(() => {});
    }
  };

  const pump = (async () => {
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (frame.trim()) dispatchFrame(frame);
        }
      }
    } catch {
      // Closed or aborted.
    } finally {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
    }
  })();

  return {
    subscriberId,
    async updateMatch(patch) {
      if (closed) return false;
      try {
        const res = await fetch(`${base}/internal/watch`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-cloud-acp-secret": secret,
          },
          body: JSON.stringify({ subscriberId, ...patch }),
          signal: controller.signal,
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    async decide(requestId, decision, { updatedPermissions, message } = {}) {
      try {
        const res = await fetch(`${base}/internal/decide`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-cloud-acp-secret": secret,
          },
          body: JSON.stringify({ requestId, decision, updatedPermissions, message }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    async close() {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
      try { await reader.cancel(); } catch {}
      await pump.catch(() => {});
    },
  };
}
