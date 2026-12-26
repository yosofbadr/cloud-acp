import { spawn } from "node:child_process";
import {
  claudeLink,
  defaultWorkspaceRoots,
  extractAllClaudeSessionIds,
  findLocalRepoBySlug,
  parseRepoSlug,
  readGitOriginSlug,
} from "./claude-transcript.mjs";
import { openSessionInT3 } from "./t3-sync.mjs";

function runGh(ghBin, args, { env, signal, timeout = 30_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(ghBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    const stop = () => child.kill("SIGTERM");
    const timer = timeout && setTimeout(stop, timeout).unref();
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        rejectPromise(new Error(`Could not find '${ghBin}' on PATH. Install GitHub CLI (https://cli.github.com) and run 'gh auth login'.`));
        return;
      }
      rejectPromise(error);
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export async function discoverGithubCloudSessions({
  repo,
  workflow,
  failuresOnly = false,
  includeIssues = false,
  limit = 5,
  ghBin = "gh",
  env = process.env,
  signal,
} = {}) {
  const slug = parseRepoSlug(repo || "") || (await readGitOriginSlug(process.cwd()));
  if (!slug) {
    throw new Error("Specify a GitHub repository (<owner/repo>) or run inside a checkout with a GitHub origin.");
  }

  const found = new Map();
  const record = (remoteId, meta) => {
    if (!found.has(remoteId)) {
      found.set(remoteId, { remoteId, repo: slug, url: claudeLink(remoteId), ...meta });
    }
  };

  const listArgs = [
    "run", "list",
    "--repo", slug,
    "--limit", String(limit),
    "--json", "databaseId,displayTitle,workflowName,status,conclusion,headSha,headBranch,url,createdAt",
  ];
  if (workflow) listArgs.push("--workflow", workflow);
  if (failuresOnly) listArgs.push("--status", "failure");

  const listRes = await runGh(ghBin, listArgs, { env, signal });
  if (listRes.code !== 0) {
    throw new Error(`gh run list failed: ${(listRes.stderr || listRes.stdout).trim()}`);
  }
  const runs = safeJson(listRes.stdout, []);

  const checkedShas = new Set();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (run.headSha && !checkedShas.has(run.headSha)) {
      checkedShas.add(run.headSha);
      const statusRes = await runGh(
        ghBin,
        ["api", `repos/${slug}/commits/${run.headSha}/statuses`],
        { env, signal },
      );
      if (statusRes.code === 0) {
        const statuses = safeJson(statusRes.stdout, []);
        for (const st of Array.isArray(statuses) ? statuses : []) {
          if (failuresOnly && st.state !== "failure" && st.state !== "error") continue;
          const ids = extractAllClaudeSessionIds(`${st.target_url || ""}\n${st.description || ""}`);
          for (const id of ids) {
            record(id, {
              title: st.context ? `CI: ${st.context}` : `CI: ${run.workflowName || run.displayTitle}`,
              status: st.state === "pending" ? "Running" : st.state,
              source: "commit-status",
              updatedAt: st.updated_at || run.createdAt,
            });
          }
        }
      }

      const checkRes = await runGh(
        ghBin,
        ["api", `repos/${slug}/commits/${run.headSha}/check-runs`],
        { env, signal },
      );
      if (checkRes.code === 0) {
        const payload = safeJson(checkRes.stdout, {});
        for (const cr of Array.isArray(payload?.check_runs) ? payload.check_runs : []) {
          if (failuresOnly && cr.conclusion !== "failure" && cr.conclusion !== "timed_out") continue;
          const blob = `${cr.details_url || ""}\n${cr.output?.title || ""}\n${cr.output?.summary || ""}`;
          for (const id of extractAllClaudeSessionIds(blob)) {
            record(id, {
              title: cr.name ? `CI: ${cr.name}` : `CI: ${run.workflowName || run.displayTitle}`,
              status: cr.status === "in_progress" ? "Running" : (cr.conclusion || cr.status),
              source: "check-run",
              updatedAt: cr.started_at || run.createdAt,
            });
          }
        }
      }
    }

    if (run.status === "completed") {
      const logFlag = failuresOnly ? "--log-failed" : "--log";
      const logRes = await runGh(
        ghBin,
        ["run", "view", String(run.databaseId), "--repo", slug, logFlag],
        { env, signal, timeout: 45_000 },
      );
      if (logRes.code === 0 && logRes.stdout) {
        for (const id of extractAllClaudeSessionIds(logRes.stdout)) {
          record(id, {
            title: `CI: ${run.workflowName || run.displayTitle || run.databaseId}`,
            status: run.conclusion || run.status,
            source: "workflow-log",
            updatedAt: run.createdAt,
          });
        }
      }
    }
  }

  if (includeIssues) {
    const issueRes = await runGh(
      ghBin,
      ["issue", "list", "--repo", slug, "--state", "open", "--limit", "10", "--json", "number,title,body,updatedAt"],
      { env, signal },
    );
    if (issueRes.code === 0) {
      const issues = safeJson(issueRes.stdout, []);
      for (const issue of Array.isArray(issues) ? issues : []) {
        for (const id of extractAllClaudeSessionIds(issue.body || "")) {
          record(id, {
            title: `Issue #${issue.number}: ${issue.title}`,
            status: "Awaiting input",
            source: "issue",
            updatedAt: issue.updatedAt,
          });
        }
      }
    }
  }

  return { repo: slug, discovered: [...found.values()] };
}

export async function syncGithubCloudSessions({
  sessions,
  repo,
  cwd,
  workflow,
  failuresOnly = false,
  includeIssues = false,
  limit = 5,
  openInT3 = true,
  providerId,
  model = "default",
  dryRun = false,
  ghBin = "gh",
  t3Bin = "t3",
  claudeBin = "claude",
  searchRoots = defaultWorkspaceRoots(),
  env = process.env,
  signal,
} = {}) {
  const { repo: slug, discovered } = await discoverGithubCloudSessions({
    repo,
    workflow,
    failuresOnly,
    includeIssues,
    limit,
    ghBin,
    env,
    signal,
  });

  const resolvedCwd = cwd || (await findLocalRepoBySlug(slug, { searchRoots }));
  const results = [];

  for (const item of discovered) {
    const existing = await sessions.findByRemoteId(item.remoteId);
    const { session, created } = await sessions.upsertRemote("claude", {
      remoteId: item.remoteId,
      cwd: resolvedCwd ?? existing?.cwd ?? undefined,
      repo: slug,
      title: existing?.title || item.title,
      status: item.status,
      url: item.url,
      updatedAt: item.updatedAt,
    });

    if (!openInT3) {
      results.push({
        remoteId: item.remoteId,
        title: session.title,
        source: item.source,
        action: created ? "registered" : "seen",
      });
      continue;
    }

    if (session.t3ThreadId) {
      results.push({
        remoteId: item.remoteId,
        title: session.title,
        source: item.source,
        threadId: session.t3ThreadId,
        action: "already_open",
      });
      continue;
    }

    const opened = await openSessionInT3({
      sessions,
      session,
      providerId,
      model,
      dryRun,
      t3Bin,
      claudeBin,
      searchRoots,
      env,
      signal,
    });
    results.push({ ...opened, source: item.source });
  }

  return { repo: slug, discoveredCount: discovered.length, results };
}
