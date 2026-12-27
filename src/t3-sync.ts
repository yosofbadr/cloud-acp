import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { getCloudSessions, listCloudSessions, type CloudSessionInfo } from "./claude-cloud-client.js";
import {
  claudeLink,
  defaultWorkspaceRoots,
  findLocalRepoBySlug,
  readGitOriginSlug,
  resolveRepoForSession,
} from "./claude-transcript.js";
import type { SessionRecord, Sessions } from "./sessions.js";

const activeStatusPattern = /\b(?:running|unread|awaiting|pending|in_progress|requires_action)\b/i;

export interface T3SyncResult {
  remoteId: string;
  cwd?: string | null;
  title?: string | null;
  threadId?: string | null;
  action: "created" | "synced" | "unchanged" | "skipped" | "would_create" | "would_sync" | "would_discover" | "error";
  command?: string[];
  reason?: string;
  error?: string;
}

export interface DiscoveredCloudSession extends CloudSessionInfo {
  cwd: string | null;
}

export interface DiscoverCloudSessionsOptions {
  sessions?: Sessions;
  claudeBin?: string;
  claudeConfigDir?: string;
  searchRoots?: string[];
  includeArchived?: boolean;
  includeBridge?: boolean;
  cwdFilter?: string;
  upsert?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface OpenSessionInT3Options {
  sessions: Sessions;
  session: SessionRecord;
  providerId?: string | null;
  model?: string;
  t3Bin?: string;
  claudeBin?: string;
  watch?: boolean;
  dryRun?: boolean;
  searchRoots?: string[];
  extraPaths?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface SyncSessionsToT3Options {
  sessions: Sessions;
  providerId?: string;
  model?: string;
  t3Bin?: string;
  claudeBin?: string;
  claudeConfigDir?: string;
  discoveredIds?: ReadonlySet<string>;
  cwdFilter?: string;
  force?: boolean;
  dryRun?: boolean;
  searchRoots?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runCommand(
  command: string,
  args: string[],
  { env, signal, timeout = 120_000 }: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    const stop = () => child.kill("SIGTERM");
    const timer = timeout ? setTimeout(stop, timeout).unref() : undefined;
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", (error: NodeJS.ErrnoException) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        rejectPromise(new Error(`Could not find '${command}' on PATH.`));
        return;
      }
      rejectPromise(error);
    });
    child.once("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      resolvePromise({ code, signal: exitSignal, stdout, stderr });
    });
  });
}

function parseJsonOutput(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
    }
    return null;
  }
}

export async function detectT3ClaudeCloudProvider(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (env.CLOUD_ACP_T3_PROVIDER) return env.CLOUD_ACP_T3_PROVIDER;
  const t3Home = env.T3CODE_HOME || join(homedir(), ".t3");
  const settingsPath = env.CLOUD_ACP_T3_SETTINGS || join(t3Home, "userdata", "settings.json");
  const raw = await readFile(settingsPath, "utf8").catch(() => null);
  if (!raw) return null;
  let parsed: { providerInstances?: Record<string, { enabled?: boolean; displayName?: string }> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return null;
  }
  const instances = parsed?.providerInstances;
  if (!instances || typeof instances !== "object") return null;

  for (const [id, config] of Object.entries(instances)) {
    if (!config || config.enabled === false) continue;
    const blob = JSON.stringify(config).toLowerCase();
    if (blob.includes("cloud-acp") && blob.includes("claude")) return id;
    if (/claude[-_\s]?cloud/i.test(id) || /claude[-_\s]?cloud/i.test(config.displayName || "")) return id;
  }
  return null;
}

export async function resolveSessionWorkspace(
  session: Pick<SessionRecord, "cwd" | "repo" | "remoteId">,
  {
    claudeBin = "claude",
    searchRoots = defaultWorkspaceRoots(),
    extraPaths = [],
    probeRepo = true,
    env = process.env,
    signal,
  }: {
    claudeBin?: string;
    searchRoots?: string[];
    extraPaths?: string[];
    probeRepo?: boolean;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  } = {},
): Promise<{ cwd: string | null; repo: string | null }> {
  if (session.cwd) {
    const exists = await stat(session.cwd).then((s) => s.isDirectory()).catch(() => false);
    if (exists) {
      const repo = session.repo || (await readGitOriginSlug(session.cwd));
      return { cwd: resolve(session.cwd), repo };
    }
  }

  let repo = session.repo || null;
  if (!repo && probeRepo && session.remoteId) {
    repo = await resolveRepoForSession(session.remoteId, { claudeBin, env, signal }).catch(() => null);
  }
  if (!repo) return { cwd: null, repo: null };

  const cwd = await findLocalRepoBySlug(repo, { searchRoots, extraPaths });
  return { cwd, repo };
}

export async function openSessionInT3({
  sessions,
  session,
  providerId,
  model,
  t3Bin = "t3",
  claudeBin = "claude",
  watch = true,
  dryRun = false,
  searchRoots = defaultWorkspaceRoots(),
  extraPaths = [],
  env = process.env,
  signal,
}: OpenSessionInT3Options): Promise<T3SyncResult> {
  const remoteId = session.remoteId || "";
  const resolvedModel = model || env.CLOUD_ACP_CLAUDE_MODEL || "opus";
  const targetProvider = providerId || (await detectT3ClaudeCloudProvider(env));
  if (!targetProvider && !dryRun) {
    throw new Error(
      "Could not find a Claude Cloud ACP provider in T3 Code settings. " +
      "Run `cloud-acp setup` for setup instructions, or pass --provider <id>.",
    );
  }

  if (!session.cwd) {
    const resolved = await resolveSessionWorkspace(session, {
      claudeBin,
      searchRoots,
      extraPaths,
      env,
      signal,
    });
    if (resolved.repo && !session.repo) session.repo = resolved.repo;
    if (resolved.cwd) {
      session.cwd = resolved.cwd;
      if (!session.title) session.title = `${basename(resolved.cwd)} / ${remoteId.slice(-8)}`;
      await sessions.save(session);
    }
  }

  if (!session.cwd) {
    return {
      remoteId,
      title: session.title,
      action: "skipped",
      reason: session.repo ? `No local checkout found for ${session.repo}` : "Could not determine repository",
    };
  }

  if (session.t3ThreadId) {
    const args = ["thread", "send", "--json", session.t3ThreadId, "/sync"];
    if (dryRun) {
      return {
        remoteId,
        cwd: session.cwd,
        title: session.title,
        threadId: session.t3ThreadId,
        action: "would_sync",
        command: [t3Bin, ...args],
      };
    }
    const run = await runCommand(t3Bin, args, { env, signal, timeout: 180_000 });
    if (run.code !== 0) {
      return {
        remoteId,
        cwd: session.cwd,
        title: session.title,
        threadId: session.t3ThreadId,
        action: "error",
        error: (run.stderr || run.stdout || `exit code ${run.code}`).trim().slice(0, 300),
      };
    }
    session.lastT3SyncAt = new Date().toISOString();
    await sessions.save(session);
    return {
      remoteId,
      cwd: session.cwd,
      title: session.title,
      threadId: session.t3ThreadId,
      action: "synced",
    };
  }

  const title = session.title || `${basename(session.cwd)} / ${remoteId.slice(-8)}`;
  const verb = watch || (session.status && activeStatusPattern.test(session.status)) ? "watch" : "attach";
  const args = [
    "thread", "start",
    "--provider", targetProvider || "<provider-id>",
    "--model", resolvedModel,
    "--title", title,
    "--json",
    session.cwd,
    `${verb} ${remoteId}`,
  ];
  if (dryRun) {
    return { remoteId, cwd: session.cwd, title, action: "would_create", command: [t3Bin, ...args] };
  }

  const run = await runCommand(t3Bin, args, { env, signal, timeout: 180_000 });
  const parsed = parseJsonOutput(run.stdout);
  const threadId = typeof parsed?.threadId === "string"
    ? parsed.threadId
    : (typeof parsed?.id === "string" ? parsed.id : null);
  if (run.code !== 0 || !threadId) {
    return {
      remoteId,
      cwd: session.cwd,
      title,
      action: "error",
      error: (run.stderr || run.stdout || `exit code ${run.code}`).trim().slice(0, 300),
    };
  }
  session.t3ThreadId = threadId;
  session.t3ProviderId = targetProvider;
  session.lastT3SyncAt = new Date().toISOString();
  await sessions.save(session);
  return { remoteId, cwd: session.cwd, title, threadId, action: "created" };
}

export async function discoverCloudSessions({
  sessions,
  claudeBin = "claude",
  claudeConfigDir,
  searchRoots = defaultWorkspaceRoots(),
  includeArchived = false,
  includeBridge = false,
  cwdFilter,
  upsert = true,
  timeoutMs = 20_000,
  env = process.env,
  signal,
}: DiscoverCloudSessionsOptions = {}): Promise<{
  cloudSessions: CloudSessionInfo[];
  discovered: DiscoveredCloudSession[];
  matched: DiscoveredCloudSession[];
  unmatched: DiscoveredCloudSession[];
}> {
  const cloudSessions = await listCloudSessions({
    claudeBin,
    claudeConfigDir,
    env,
    signal,
    timeoutMs,
    includeArchived,
    includeBridge,
  });

  const normalizedFilter = cwdFilter ? resolve(cwdFilter) : null;
  const filterSlug = normalizedFilter ? await readGitOriginSlug(normalizedFilter).catch(() => null) : null;
  const existing = sessions ? await sessions.all() : [];
  const extraPaths = existing.map((item) => item.cwd).filter((p): p is string => Boolean(p));
  const repoToCwd = new Map<string, string | null>();
  if (normalizedFilter && filterSlug) repoToCwd.set(filterSlug, normalizedFilter);

  const discovered: DiscoveredCloudSession[] = [];
  const matched: DiscoveredCloudSession[] = [];
  const unmatched: DiscoveredCloudSession[] = [];

  for (const remote of cloudSessions) {
    if (filterSlug && remote.repo && remote.repo !== filterSlug) continue;
    let cwd: string | null = null;
    if (remote.repo) {
      if (repoToCwd.has(remote.repo)) {
        cwd = repoToCwd.get(remote.repo) ?? null;
      } else {
        cwd = await findLocalRepoBySlug(remote.repo, { searchRoots, extraPaths });
        repoToCwd.set(remote.repo, cwd);
      }
    }
    if (normalizedFilter && (!cwd || resolve(cwd) !== normalizedFilter)) continue;

    const item: DiscoveredCloudSession = { ...remote, cwd };
    discovered.push(item);
    if (cwd) {
      matched.push(item);
      if (upsert && sessions) {
        await sessions.upsertRemote("claude", {
          remoteId: remote.remoteId,
          cwd,
          repo: remote.repo ?? undefined,
          branch: remote.branch ?? undefined,
          title: remote.title || undefined,
          status: remote.requiresAction ? "requires_action" : remote.status,
          updatedAt: remote.updatedAt ?? undefined,
          url: remote.url || claudeLink(remote.remoteId),
        });
      }
    } else {
      unmatched.push(item);
    }
  }

  return { cloudSessions, discovered, matched, unmatched };
}

function isArchivedSessionStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && status.trim().toLowerCase() === "archived";
}

function sessionNeedsT3Refresh(session: SessionRecord, force: boolean): boolean {
  return (
    force ||
    Boolean(session.status && activeStatusPattern.test(session.status)) ||
    (session.updatedAt || "") > (session.lastT3SyncAt || "")
  );
}

export async function syncSessionsToT3({
  sessions,
  providerId,
  model,
  t3Bin = "t3",
  claudeBin = "claude",
  claudeConfigDir,
  discoveredIds,
  cwdFilter,
  force = false,
  dryRun = false,
  searchRoots = defaultWorkspaceRoots(),
  env = process.env,
  signal,
}: SyncSessionsToT3Options): Promise<T3SyncResult[]> {
  const resolvedModel = model || env.CLOUD_ACP_CLAUDE_MODEL || "opus";
  const targetProvider = providerId || (await detectT3ClaudeCloudProvider(env));
  if (!targetProvider && !dryRun) {
    throw new Error(
      "Could not find a Claude Cloud ACP provider in T3 Code settings. " +
      "Run `cloud-acp setup` for setup instructions, or pass --provider <id>.",
    );
  }

  const allSessions = (await sessions.all()).filter((session) => Boolean(session.remoteId));
  const normalizedFilter = cwdFilter ? resolve(cwdFilter) : null;
  const knownPaths = allSessions.map((session) => session.cwd).filter((p): p is string => Boolean(p));
  const candidates: SessionRecord[] = [];
  const results: T3SyncResult[] = [];

  for (const session of allSessions) {
    const remoteId = session.remoteId!;
    if (!session.cwd) {
      const resolved = await resolveSessionWorkspace(session, {
        claudeBin,
        searchRoots,
        extraPaths: knownPaths,
        env,
        signal,
      });
      if (resolved.repo && !session.repo) session.repo = resolved.repo;
      if (resolved.cwd) {
        session.cwd = resolved.cwd;
        if (!session.title) session.title = `${basename(resolved.cwd)} / ${remoteId.slice(-8)}`;
        await sessions.save(session);
      }
    }

    if (session.cwd && normalizedFilter && resolve(session.cwd) !== normalizedFilter) continue;
    candidates.push(session);
  }

  // Probe registered sessions omitted from list_cloud_sessions (e.g. shared project or Duet rooms).
  if (env.CLOUD_ACP_DISABLE_CLOUD_RPC !== "1" && !force) {
    const probeIds = candidates
      .filter(
        (session) =>
          Boolean(session.t3ThreadId) &&
          !discoveredIds?.has(session.remoteId!) &&
          !isArchivedSessionStatus(session.status) &&
          !sessionNeedsT3Refresh(session, false),
      )
      .map((session) => session.remoteId!);

    if (probeIds.length > 0) {
      const refreshed = await getCloudSessions(probeIds, {
        claudeBin,
        claudeConfigDir,
        env,
        signal,
      }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        return new Map<string, CloudSessionInfo>();
      });

      for (const session of candidates) {
        const detail = refreshed.get(session.remoteId!);
        if (!detail) continue;
        const nextStatus = detail.requiresAction ? "requires_action" : detail.status;
        const nextUpdatedAt = detail.updatedAt ?? session.updatedAt;
        const nextTitle = detail.title || session.title;
        const nextRepo = detail.repo ?? session.repo;
        const nextBranch = detail.branch ?? session.branch;
        const changed =
          nextStatus !== session.status ||
          nextUpdatedAt !== session.updatedAt ||
          nextTitle !== session.title ||
          nextRepo !== session.repo ||
          nextBranch !== session.branch;
        session.status = nextStatus;
        session.updatedAt = nextUpdatedAt;
        session.title = nextTitle;
        session.repo = nextRepo;
        session.branch = nextBranch;
        if (changed && !dryRun) {
          await sessions.save(session);
        }
      }
    }
  }

  for (const session of candidates) {
    const remoteId = session.remoteId!;
    if (session.t3ThreadId) {
      const shouldRefresh = sessionNeedsT3Refresh(session, force);
      if (!shouldRefresh) {
        results.push({
          remoteId,
          cwd: session.cwd,
          title: session.title,
          threadId: session.t3ThreadId,
          action: "unchanged",
        });
        continue;
      }
    }

    results.push(await openSessionInT3({
      sessions,
      session,
      providerId: targetProvider,
      model: resolvedModel,
      t3Bin,
      claudeBin,
      watch: Boolean(session.status && activeStatusPattern.test(session.status)),
      dryRun,
      searchRoots,
      extraPaths: knownPaths,
      env,
      signal,
    }));
  }

  return results;
}
