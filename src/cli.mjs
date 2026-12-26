#!/usr/bin/env node

import { execFile as execFileCallback } from "node:child_process";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import {
  claudeLink,
  defaultWorkspaceRoots,
  extractClaudeSessionId,
  fetchClaudeTranscript,
  findLocalRepoBySlug,
  formatTranscriptForTerminal,
  parseRepoSlug,
  readGitOriginSlug,
  resolveRepoForSession,
} from "./claude-transcript.mjs";
import { syncGithubCloudSessions } from "./github-watch.mjs";
import { installHooksInRepo } from "./hooks.mjs";
import { loaders, providers } from "./providers.mjs";
import {
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_PORT,
  createRelayServer,
  loadOrCreateRelaySecret,
  relaySecretPath,
} from "./relay.mjs";
import { Sessions } from "./sessions.mjs";
import {
  detectT3ClaudeCloudProvider,
  openSessionInT3,
  resolveSessionWorkspace,
  syncSessionsToT3,
} from "./t3-sync.mjs";

const execFile = promisify(execFileCallback);
const version = "0.3.0";
const usage = `Usage:
  cloud-acp <codex|claude>                         Run as an ACP agent over stdio
  cloud-acp relay [--port <n>] [--print-config]    Run the local hook & approval relay server
  cloud-acp init-hooks [repo_path]                 Install secret-free Claude Cloud hooks into a repo
  cloud-acp open <url|session_id> [options]        Register and open a cloud session in T3 Code
  cloud-acp watch-github [owner/repo] [options]    Open CI/issue cloud sessions from GitHub in T3 Code
  cloud-acp fetch <url|session_id> [options]       Fetch and display a Claude Cloud transcript
  cloud-acp register <url|session_id> [options]    Register an existing Claude Cloud session
  cloud-acp list [--cwd <path>] [--json]           List registered Claude Cloud sessions
  cloud-acp sync [options]                         Create/refresh T3 Code threads for cloud sessions
  cloud-acp setup                                  Check prerequisites and print client setup snippets
  cloud-acp t3-provider                            Print the configured T3 Code Claude Cloud provider ID`;

const stateRoot = () => process.env.CLOUD_ACP_STATE_DIR || join(homedir(), ".cloud-acp");

// T3 Code wraps ACP prompts with local orchestration/runtime instructions and tool-sender prefixes
// that do not apply to cloud VMs and would otherwise hide attach/watch/sync commands.
const t3PromptEnvelope =
  /(?:^|\n)<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/;
const t3RuntimeSuffix = /\s*<runtime_info>In case you're asked: you are running in T3 Code[\s\S]*$/;
const t3SenderPrefix = /^\[T3 Code: [^\n]+\]\r?\n\r?\n/;

export function unwrapClientPrompt(text) {
  let result = text;
  const envelope = t3PromptEnvelope.exec(result);
  if (envelope) {
    result = envelope[1] ?? envelope[2] ?? result;
  } else {
    result = result.replace(t3RuntimeSuffix, "");
  }
  return result.replace(t3SenderPrefix, "");
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "dry-run",
  "force",
  "failures-only",
  "issues",
  "register-only",
  "no-watch",
  "print-config",
]);

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
    } else if (name === "watch") {
      if (next && !next.startsWith("--") && /^\d+$/.test(next)) {
        flags.watch = Number(next);
        i += 1;
      } else {
        flags.watch = 60;
      }
    } else if (next !== undefined) {
      flags[name] = next;
      i += 1;
    } else {
      flags[name] = true;
    }
  }
  return { positionals, flags };
}

const [command, ...rest] = process.argv.slice(2);

if (command === "--help" || command === "-h" || !command) {
  console.log(usage);
} else if (command === "--version" || command === "-v") {
  console.log(version);
} else if (Object.hasOwn(providers, command) && rest.length === 0) {
  await serve(command);
} else if (command === "relay") {
  await runRelay(rest);
} else if (command === "init-hooks") {
  await runInitHooks(rest);
} else if (command === "open") {
  await runOpen(rest);
} else if (command === "watch-github") {
  await runWatchGithub(rest);
} else if (command === "register") {
  await runRegister(rest);
} else if (command === "fetch") {
  await runFetch(rest);
} else if (command === "list") {
  await runList(rest);
} else if (command === "sync") {
  await runSync(rest);
} else if (command === "setup") {
  await runSetup();
} else if (command === "t3-provider") {
  const id = await detectT3ClaudeCloudProvider();
  if (id) console.log(id);
  else process.exitCode = 1;
} else {
  console.error(usage);
  process.exitCode = 2;
}

async function resolveAndUpsert(remoteId, flags, sessions) {
  const claudeBin = process.env.CLOUD_ACP_CLAUDE_BIN || "claude";
  let repo = parseRepoSlug(flags.repo || "");
  let cwd = flags.cwd ? resolve(flags.cwd) : null;

  if (!cwd && repo) {
    cwd = await findLocalRepoBySlug(repo, { searchRoots: defaultWorkspaceRoots() });
  }
  if (!cwd && !repo) {
    repo = await resolveRepoForSession(remoteId, { claudeBin }).catch(() => null);
    if (repo) cwd = await findLocalRepoBySlug(repo, { searchRoots: defaultWorkspaceRoots() });
  }
  if (!cwd && !repo) {
    const cwdSlug = await readGitOriginSlug(process.cwd());
    if (cwdSlug) {
      cwd = process.cwd();
      repo = cwdSlug;
    }
  }
  if (cwd && !repo) {
    repo = await readGitOriginSlug(cwd);
  }

  return sessions.upsertRemote("claude", {
    remoteId,
    cwd: cwd ?? undefined,
    repo: repo ?? undefined,
    title: typeof flags.title === "string" ? flags.title : undefined,
    status: typeof flags.status === "string" ? flags.status : undefined,
    url: claudeLink(remoteId),
  });
}

async function runRelay(argv) {
  const { flags } = parseFlags(argv);
  const root = stateRoot();
  const secret = await loadOrCreateRelaySecret(root);
  const host = typeof flags.host === "string" ? flags.host : DEFAULT_RELAY_HOST;
  const port = Number(flags.port || process.env.CLOUD_ACP_RELAY_PORT || DEFAULT_RELAY_PORT);

  if (flags["print-config"]) {
    const publicUrl = process.env.CLOUD_ACP_HOOK_URL || "<your-https-tunnel-url>";
    console.log(`Relay listen:  http://${host}:${port}`);
    console.log(`Secret file:   ${relaySecretPath(root)}`);
    console.log("\nClaude Cloud Environment variables (claude.ai/code -> Environment settings):");
    console.log(`  CLOUD_ACP_HOOK_URL=${publicUrl}`);
    console.log(`  CLOUD_ACP_HOOK_SECRET=${secret}`);
    return;
  }

  const relay = createRelayServer({ secret });
  await new Promise((resolveListen, rejectListen) => {
    relay.server.once("error", rejectListen);
    relay.server.listen(port, host, resolveListen);
  });
  const addr = relay.server.address();
  console.error(`cloud-acp relay ${version} listening on http://${host}:${addr.port} (secret: ${relaySecretPath(root)})`);

  const shutdown = () => {
    relay.closeAll();
    relay.server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function runInitHooks(argv) {
  const { positionals, flags } = parseFlags(argv);
  const targetDir = resolve(positionals[0] || process.cwd());
  const root = stateRoot();
  const secret = await loadOrCreateRelaySecret(root);
  const result = await installHooksInRepo(targetDir);

  if (flags.json) {
    console.log(JSON.stringify({ ...result, secretFile: relaySecretPath(root) }, null, 2));
    return;
  }
  console.log(`Installed cloud-acp hooks in ${targetDir}:`);
  console.log(`  script:   ${result.scriptPath}`);
  console.log(`  settings: ${result.settingsPath}`);
  console.log(`  events:   ${result.events.join(", ")}`);
  console.log("\nThese files contain no secrets or URLs and no-op locally (CLAUDE_CODE_REMOTE != true).");
  console.log("Set these in your Claude Cloud Environment variables (claude.ai/code):");
  console.log(`  CLOUD_ACP_HOOK_URL=<your-https-relay-url>`);
  console.log(`  CLOUD_ACP_HOOK_SECRET=${secret}`);
}

async function runRegister(argv) {
  const { positionals, flags } = parseFlags(argv);
  const remoteId = extractClaudeSessionId(positionals[0] || "");
  if (!remoteId) {
    console.error("Usage: cloud-acp register <url|session_id> [--cwd <path>] [--repo <owner/repo>] [--title <title>] [--status <status>]");
    process.exitCode = 2;
    return;
  }

  const sessions = new Sessions(join(stateRoot(), "claude"));
  const { session, created } = await resolveAndUpsert(remoteId, flags, sessions);

  if (flags.json) {
    console.log(JSON.stringify({ created, session }, null, 2));
    return;
  }
  console.log(`${created ? "Registered" : "Updated"} ${session.remoteId} -> ${session.sessionId}`);
  if (session.repo) console.log(`  repo:  ${session.repo}`);
  if (session.cwd) console.log(`  cwd:   ${session.cwd}`);
  if (session.title) console.log(`  title: ${session.title}`);
  console.log(`  link:  ${claudeLink(session.remoteId)}`);
}

async function runOpen(argv) {
  const { positionals, flags } = parseFlags(argv);
  const remoteId = extractClaudeSessionId(positionals[0] || "");
  if (!remoteId) {
    console.error("Usage: cloud-acp open <url|session_id> [--cwd <path>] [--repo <owner/repo>] [--title <title>] [--provider <id>] [--dry-run]");
    process.exitCode = 2;
    return;
  }

  const sessions = new Sessions(join(stateRoot(), "claude"));
  const { session } = await resolveAndUpsert(remoteId, flags, sessions);
  const result = await openSessionInT3({
    sessions,
    session,
    providerId: typeof flags.provider === "string" ? flags.provider : undefined,
    model: typeof flags.model === "string" ? flags.model : "default",
    t3Bin: process.env.CLOUD_ACP_T3_BIN || "t3",
    claudeBin: process.env.CLOUD_ACP_CLAUDE_BIN || "claude",
    watch: !flags["no-watch"],
    dryRun: Boolean(flags["dry-run"]),
    searchRoots: defaultWorkspaceRoots(),
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const extra = result.threadId ? ` (${result.threadId})` : result.reason ? ` (${result.reason})` : result.error ? ` (${result.error})` : "";
    console.log(`${result.action.padEnd(12)} ${result.remoteId}  ${result.title || ""}${extra}`);
  }
  if (result.action === "error" || result.action === "skipped") process.exitCode = 1;
}

async function runWatchGithub(argv) {
  const { positionals, flags } = parseFlags(argv);
  const sessions = new Sessions(join(stateRoot(), "claude"));
  const runOnce = async () => {
    const out = await syncGithubCloudSessions({
      sessions,
      repo: positionals[0] || (typeof flags.repo === "string" ? flags.repo : undefined),
      cwd: typeof flags.cwd === "string" ? resolve(flags.cwd) : undefined,
      workflow: typeof flags.workflow === "string" ? flags.workflow : undefined,
      failuresOnly: Boolean(flags["failures-only"]),
      includeIssues: Boolean(flags.issues),
      limit: flags.limit ? Number(flags.limit) : 5,
      openInT3: !flags["register-only"],
      providerId: typeof flags.provider === "string" ? flags.provider : undefined,
      model: typeof flags.model === "string" ? flags.model : "default",
      dryRun: Boolean(flags["dry-run"]),
      ghBin: process.env.CLOUD_ACP_GH_BIN || "gh",
      t3Bin: process.env.CLOUD_ACP_T3_BIN || "t3",
      claudeBin: process.env.CLOUD_ACP_CLAUDE_BIN || "claude",
      searchRoots: defaultWorkspaceRoots(),
    });
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else if (out.results.length === 0) {
      console.log(`No Claude Cloud session links found in ${out.repo}.`);
    } else {
      for (const item of out.results) {
        const extra = item.threadId ? ` (${item.threadId})` : item.reason ? ` (${item.reason})` : item.error ? ` (${item.error})` : "";
        console.log(`${item.action.padEnd(12)} ${item.remoteId}  [${item.source}] ${item.title || ""}${extra}`);
      }
    }
  };

  await runOnce();
  if (flags.watch) {
    const intervalMs = Math.max(Number(flags.watch) * 1000, 10_000);
    console.error(`Watching GitHub every ${intervalMs / 1000}s. Press Ctrl+C to stop.`);
    for (;;) {
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
      await runOnce();
    }
  }
}

async function runFetch(argv) {
  const { positionals, flags } = parseFlags(argv);
  const remoteId = extractClaudeSessionId(positionals[0] || "");
  if (!remoteId) {
    console.error("Usage: cloud-acp fetch <url|session_id> [--cwd <path>] [--json]");
    process.exitCode = 2;
    return;
  }

  const sessions = new Sessions(join(stateRoot(), "claude"));
  const claudeBin = process.env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const existing = await sessions.findByRemoteId(remoteId);
  let cwd = flags.cwd ? resolve(flags.cwd) : existing?.cwd ?? null;
  let repo = existing?.repo ?? null;

  if (!cwd) {
    const resolved = await resolveSessionWorkspace(
      { remoteId, repo },
      { claudeBin, searchRoots: defaultWorkspaceRoots() },
    );
    cwd = resolved.cwd;
    repo = resolved.repo ?? repo;
  }
  if (!cwd) {
    console.error(
      repo
        ? `Session ${remoteId} belongs to ${repo}, but no local checkout was found. Pass --cwd <path>.`
        : `Could not resolve a local checkout for ${remoteId}. Pass --cwd <path>.`,
    );
    process.exitCode = 1;
    return;
  }

  const transcript = await fetchClaudeTranscript({
    remoteId,
    cwd,
    claudeBin,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    mediaDir: sessions.mediaDirectory,
  });
  await sessions.saveTranscript(remoteId, transcript);
  await sessions.upsertRemote("claude", {
    remoteId,
    cwd,
    repo: transcript.repo ?? repo ?? undefined,
    branch: transcript.branch ?? undefined,
    title: existing?.title || transcript.title || undefined,
    url: claudeLink(remoteId),
  });

  if (flags.json) {
    console.log(JSON.stringify(transcript, null, 2));
  } else {
    console.log(formatTranscriptForTerminal(transcript));
  }
}

async function runList(argv) {
  const { flags } = parseFlags(argv);
  const sessions = new Sessions(join(stateRoot(), "claude"));
  const cwdFilter = flags.cwd ? resolve(flags.cwd) : null;
  const items = (await sessions.all()).filter(
    (session) => session.remoteId && (!cwdFilter || (session.cwd && resolve(session.cwd) === cwdFilter)),
  );

  if (flags.json) {
    console.log(JSON.stringify({ sessions: items }, null, 2));
    return;
  }
  if (items.length === 0) {
    console.log("No registered Claude Cloud sessions.");
    return;
  }
  for (const session of items) {
    const status = session.status ? `[${session.status}] ` : "";
    const thread = session.t3ThreadId ? `t3:${session.t3ThreadId}` : "not-in-t3";
    const repo = session.repo || (session.cwd ? basename(session.cwd) : "unresolved");
    console.log(`${session.remoteId}  ${status}${session.title || "(untitled)"}  (${repo}, ${thread})`);
  }
}

async function runSync(argv) {
  const { flags } = parseFlags(argv);
  const sessions = new Sessions(join(stateRoot(), "claude"));
  const runOnce = async () => {
    const results = await syncSessionsToT3({
      sessions,
      providerId: typeof flags.provider === "string" ? flags.provider : undefined,
      model: typeof flags.model === "string" ? flags.model : "default",
      t3Bin: process.env.CLOUD_ACP_T3_BIN || "t3",
      claudeBin: process.env.CLOUD_ACP_CLAUDE_BIN || "claude",
      cwdFilter: typeof flags.cwd === "string" ? flags.cwd : undefined,
      force: Boolean(flags.force),
      dryRun: Boolean(flags["dry-run"]),
      searchRoots: defaultWorkspaceRoots(),
    });
    if (flags.json) {
      console.log(JSON.stringify({ results }, null, 2));
    } else if (results.length === 0) {
      console.log("No registered Claude Cloud sessions to sync.");
    } else {
      for (const item of results) {
        const extra = item.threadId ? ` (${item.threadId})` : item.reason ? ` (${item.reason})` : item.error ? ` (${item.error})` : "";
        console.log(`${item.action.padEnd(12)} ${item.remoteId}  ${item.title || ""}${extra}`);
      }
    }
  };

  await runOnce();
  if (flags.watch) {
    const intervalMs = Math.max(Number(flags.watch) * 1000, 5000);
    console.error(`Watching every ${intervalMs / 1000}s. Press Ctrl+C to stop.`);
    for (;;) {
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
      await runOnce();
    }
  }
}

async function probeBinary(bin, args = ["--version"]) {
  try {
    const { stdout } = await execFile(bin, args, { timeout: 5000 });
    return { ok: true, output: stdout.trim().split(/\r?\n/)[0] || "installed" };
  } catch (error) {
    return { ok: false, output: error.code === "ENOENT" ? "not found" : error.message };
  }
}

async function runSetup() {
  const claudeBin = process.env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const codexBin = process.env.CLOUD_ACP_CODEX_BIN || "codex";
  const t3Bin = process.env.CLOUD_ACP_T3_BIN || "t3";
  const ghBin = process.env.CLOUD_ACP_GH_BIN || "gh";

  const [claudeVer, codexVer, t3Ver, ghVer, t3Provider] = await Promise.all([
    probeBinary(claudeBin),
    probeBinary(codexBin),
    probeBinary(t3Bin),
    probeBinary(ghBin),
    detectT3ClaudeCloudProvider(),
  ]);

  const cliPath = fileURLToPath(import.meta.url);
  console.log(`cloud-acp ${version} setup check\n`);
  console.log(`  node:        ${process.version} (${process.execPath})`);
  console.log(`  claude:      ${claudeVer.ok ? claudeVer.output : "missing — install Claude Code and run `claude auth login`"}`);
  console.log(`  codex:       ${codexVer.ok ? codexVer.output : "not installed (optional, for Codex Cloud)"}`);
  console.log(`  t3 CLI:      ${t3Ver.ok ? t3Ver.output : "not installed (optional, for `cloud-acp open/sync/watch-github`)"}`);
  console.log(`  gh CLI:      ${ghVer.ok ? ghVer.output : "not installed (optional, for `cloud-acp watch-github`)"}`);
  console.log(`  T3 provider: ${t3Provider || "not configured yet"}\n`);

  console.log("T3 Code (Settings -> Providers -> Add provider -> Show more -> Local ACP command):");
  console.log(`  Executable: ${process.execPath}`);
  console.log(`  Arguments:  ${cliPath}, claude`);
  console.log("  Name:       Claude Cloud\n");

  console.log("Zed (~/.config/zed/settings.json):");
  console.log(JSON.stringify({
    agent_servers: {
      "Claude Cloud": {
        command: process.execPath,
        args: [cliPath, "claude"],
      },
    },
  }, null, 2));
}

async function serve(provider) {
  const sessions = new Sessions(join(stateRoot(), provider));
  const active = new Map();

  function validateWorkspace({ cwd }) {
    if (!isAbsolute(cwd)) throw acp.RequestError.invalidParams(undefined, "Expected an absolute workspace path");
    return resolve(cwd);
  }

  async function getSession(sessionId) {
    const session = await sessions.get(sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(sessionId);
    return session;
  }

  const agent = acp.agent({ name: "cloud-acp", version })
    .onRequest("initialize", () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: "cloud-acp", title: provider === "codex" ? "Codex Cloud" : "Claude Cloud", version },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, resume: {} },
      },
      authMethods: [],
    }))
    .onRequest("session/new", async ({ params }) => {
      const { sessionId } = await sessions.create(validateWorkspace(params));
      return { sessionId };
    })
    .onRequest("session/list", async ({ params }) => {
      const cwd = params.cwd ? validateWorkspace(params) : undefined;
      return { sessions: await sessions.list(cwd) };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const cwd = validateWorkspace(params);
      const session = await getSession(params.sessionId);
      if (cwd !== session.cwd) throw acp.RequestError.invalidParams(undefined, "Session belongs to a different workspace");
      const emitUpdate = (update) => client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update,
      });
      await loaders[provider]({
        session,
        sessions,
        emitUpdate,
        env: process.env,
      });
      return {};
    })
    .onRequest("session/resume", async ({ params }) => {
      const cwd = validateWorkspace(params);
      const session = await getSession(params.sessionId);
      if (cwd !== session.cwd) throw acp.RequestError.invalidParams(undefined, "Session belongs to a different workspace");
      return {};
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const { sessionId, prompt } = params;
      if (active.has(sessionId)) {
        throw acp.RequestError.invalidParams(undefined, "This session already has a prompt in progress");
      }
      if (prompt.some((block) => block.type !== "text")) {
        throw acp.RequestError.invalidParams(undefined, "Cloud ACP accepts text prompts only");
      }
      const rawText = prompt.map((block) => block.text).join("\n");
      const text = unwrapClientPrompt(rawText);
      if (!text.trim()) throw acp.RequestError.invalidParams(undefined, "Expected a non-empty prompt");

      const controller = new AbortController();
      active.set(sessionId, controller);
      try {
        const session = await getSession(sessionId);
        const emitUpdate = (update) => client.notify(acp.methods.client.session.update, {
          sessionId,
          update,
        });
        const emit = (chunk) => emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        });
        const requestPermission = (request) => client.request(acp.methods.client.session.requestPermission, {
          sessionId,
          ...request,
        });
        await providers[provider]({
          cwd: session.cwd,
          remoteId: session.remoteId,
          session,
          mediaDir: sessions.mediaDirectory,
          signal: controller.signal,
          prompt: text,
          emit,
          emitUpdate,
          requestPermission,
          saveTranscript: (remoteId, transcript) => sessions.saveTranscript(remoteId, transcript),
          updateSession: async (patch) => {
            Object.assign(session, patch, { updatedAt: new Date().toISOString() });
            await sessions.save(session);
          },
          remember: async (remoteId) => {
            if (session.remoteId === remoteId) return;
            if (session.remoteId) throw new Error("Provider returned a different ID for the resumed session");
            session.remoteId = remoteId;
            if (!session.title) {
              session.title = `${basename(session.cwd)} / ${remoteId.slice(-8)}`;
            }
            session.updatedAt = new Date().toISOString();
            await sessions.save(session);
          },
        }, process.env);
        session.updatedAt = new Date().toISOString();
        await sessions.save(session);
        return { stopReason: "end_turn" };
      } catch (error) {
        if (controller.signal.aborted) return { stopReason: "cancelled" };
        if (error instanceof acp.RequestError) throw error;
        throw acp.RequestError.internalError(undefined, error.message);
      } finally {
        active.delete(sessionId);
      }
    })
    .onNotification("session/cancel", ({ params }) => {
      active.get(params.sessionId)?.abort();
    });

  const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  const connection = agent.connect(stream);
  const disconnect = () => {
    for (const controller of active.values()) controller.abort();
  };
  connection.signal.addEventListener("abort", disconnect, { once: true });
  await connection.closed;
}
