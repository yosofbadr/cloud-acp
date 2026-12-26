import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  claudeLink,
  defaultWorkspaceRoots,
  findLocalRepoBySlug,
  readGitOriginSlug,
  resolveRepoForSession,
} from "./claude-transcript.mjs";
import { listCloudSessions } from "./claude-cloud-client.mjs";

const activeStatusPattern = /\b(?:running|unread|awaiting|pending|in_progress|requires_action)\b/i;

function runCommand(command, args, { env, signal, timeout = 120_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    const stop = () => child.kill("SIGTERM");
    const timer = timeout && setTimeout(stop, timeout).unref();
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", (error) => {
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

function parseJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        continue;
      }
    }
    return null;
  }
}

export async function detectT3ClaudeCloudProvider(env = process.env) {
  if (env.CLOUD_ACP_T3_PROVIDER) return env.CLOUD_ACP_T3_PROVIDER;
  const t3Home = env.T3CODE_HOME || join(homedir(), ".t3");
  const settingsPath = env.CLOUD_ACP_T3_SETTINGS || join(t3Home, "userdata", "settings.json");
  const raw = await readFile(settingsPath, "utf8").catch(() => null);
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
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

export async function resolveSessionWorkspace(session, {
  claudeBin = "claude",
  searchRoots = defaultWorkspaceRoots(),
  extraPaths = [],
  probeRepo = true,
  env = process.env,
  signal,
} = {}) {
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
} = {}) {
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
      if (!session.title) session.title = `${basename(resolved.cwd)} / ${session.remoteId.slice(-8)}`;
      await sessions.save(session);
    }
  }

  if (!session.cwd) {
    return {
      remoteId: session.remoteId,
      title: session.title,
      action: "skipped",
      reason: session.repo ? `No local checkout found for ${session.repo}` : "Could not determine repository",
    };
  }

  if (session.t3ThreadId) {
    const args = ["thread", "send", "--json", session.t3ThreadId, "/sync"];
    if (dryRun) {
      return {
        remoteId: session.remoteId,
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
        remoteId: session.remoteId,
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
      remoteId: session.remoteId,
      cwd: session.cwd,
      title: session.title,
      threadId: session.t3ThreadId,
      action: "synced",
    };
  }

  const title = session.title || `${basename(session.cwd)} / ${session.remoteId.slice(-8)}`;
  const verb = watch || (session.status && activeStatusPattern.test(session.status)) ? "watch" : "attach";
  const args = [
    "thread", "start",
    "--provider", targetProvider || "<provider-id>",
    "--model", resolvedModel,
    "--title", title,
    "--json",
    session.cwd,
    `${verb} ${session.remoteId}`,
  ];
  if (dryRun) {
    return { remoteId: session.remoteId, cwd: session.cwd, title, action: "would_create", command: [t3Bin, ...args] };
  }

  const run = await runCommand(t3Bin, args, { env, signal, timeout: 180_000 });
  const parsed = parseJsonOutput(run.stdout);
  const threadId = parsed?.threadId || parsed?.id || null;
  if (run.code !== 0 || !threadId) {
    return {
      remoteId: session.remoteId,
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
  return { remoteId: session.remoteId, cwd: session.cwd, title, threadId, action: "created" };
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
} = {}) {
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
  const extraPaths = existing.map((item) => item.cwd).filter(Boolean);
  const repoToCwd = new Map();
  if (normalizedFilter && filterSlug) repoToCwd.set(filterSlug, normalizedFilter);

  const discovered = [];
  const matched = [];
  const unmatched = [];

  for (const remote of cloudSessions) {
    if (filterSlug && remote.repo && remote.repo !== filterSlug) continue;
    let cwd = null;
    if (remote.repo) {
      if (repoToCwd.has(remote.repo)) {
        cwd = repoToCwd.get(remote.repo);
      } else {
        cwd = await findLocalRepoBySlug(remote.repo, { searchRoots, extraPaths });
        repoToCwd.set(remote.repo, cwd);
      }
    }
    if (normalizedFilter && (!cwd || resolve(cwd) !== normalizedFilter)) continue;

    const item = { ...remote, cwd };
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

export async function syncSessionsToT3({
  sessions,
  providerId,
  model,
  t3Bin = "t3",
  claudeBin = "claude",
  cwdFilter,
  force = false,
  dryRun = false,
  searchRoots = defaultWorkspaceRoots(),
  env = process.env,
  signal,
} = {}) {
  const resolvedModel = model || env.CLOUD_ACP_CLAUDE_MODEL || "opus";
  const targetProvider = providerId || (await detectT3ClaudeCloudProvider(env));
  if (!targetProvider && !dryRun) {
    throw new Error(
      "Could not find a Claude Cloud ACP provider in T3 Code settings. " +
      "Run `cloud-acp setup` for setup instructions, or pass --provider <id>.",
    );
  }

  const allSessions = (await sessions.all()).filter((session) => session.remoteId);
  const normalizedFilter = cwdFilter ? resolve(cwdFilter) : null;
  const knownPaths = allSessions.map((session) => session.cwd).filter(Boolean);
  const results = [];

  for (const session of allSessions) {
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
        if (!session.title) session.title = `${basename(resolved.cwd)} / ${session.remoteId.slice(-8)}`;
        await sessions.save(session);
      }
    }

    if (session.cwd && normalizedFilter && resolve(session.cwd) !== normalizedFilter) continue;

    if (session.t3ThreadId) {
      const shouldRefresh =
        force ||
        Boolean(session.status && activeStatusPattern.test(session.status)) ||
        (session.updatedAt || "") > (session.lastT3SyncAt || "");
      if (!shouldRefresh) {
        results.push({
          remoteId: session.remoteId,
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
