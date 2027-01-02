#!/usr/bin/env node

import { execFile as execFileCallback } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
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
} from "./claude-transcript.js";
import { syncGithubCloudSessions } from "./github-watch.js";
import {
  PROVIDER_NAMES,
  getProvider,
  isProviderName,
  type ProviderName,
  type RemoteSessionSummary,
} from "./providers/index.js";
import { installHooksInRepo } from "./hooks.js";
import {
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_PORT,
  createRelayServer,
  loadOrCreateRelaySecret,
  readRelaySecret,
  relaySecretPath,
} from "./relay.js";
import { Sessions, type SessionRecord } from "./sessions.js";
import {
  configureT3CodeProvider,
  configureTailscaleFunnel,
  detectTailscaleFunnel,
  installBundledSkills,
  installRelayService,
  resolveClaudeBinary,
  runDoctor,
  uninstallRelayService,
} from "./setup.js";
import {
  detectT3ClaudeCloudProvider,
  discoverCloudSessions,
  openSessionInT3,
  resolveSessionWorkspace,
  syncSessionsToT3,
} from "./t3-sync.js";

const execFile = promisify(execFileCallback);
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const providerListText = PROVIDER_NAMES.join("|");
const usage = `Usage:
  cloud-acp <${providerListText}> [--login]  Run as an ACP agent over stdio (or run interactive CLI login)
  cloud-acp setup [--install] [options]            Check prerequisites or configure everything automatically
  cloud-acp doctor [--json]                        Verify CLIs, API keys, relay, HTTPS tunnel, T3 providers, and hooks
  cloud-acp relay [install|uninstall|status]       Run or manage the background hook & approval relay
  cloud-acp init-hooks [repo_path]                 Install secret-free Claude Cloud hooks into a repo
  cloud-acp open <url|session_id> [options]        Register and open a Claude Cloud session in T3 Code
  cloud-acp watch-github [owner/repo] [options]    Open CI/issue cloud sessions from GitHub in T3 Code
  cloud-acp fetch <url|session_id> [options]       Fetch and display a Claude Cloud transcript
  cloud-acp register <url|session_id> [options]    Register an existing Claude Cloud session
  cloud-acp list [--provider <name|all>] [--cloud] List registered or live cloud sessions
  cloud-acp sync [--discover] [options]            Discover and create/refresh T3 Code threads for cloud sessions
  cloud-acp t3-provider                            Print the configured T3 Code Claude Cloud provider ID`;

const stateRoot = (): string => process.env.CLOUD_ACP_STATE_DIR || join(homedir(), ".cloud-acp");

// T3 Code wraps ACP prompts with local orchestration/runtime instructions and tool-sender prefixes
// that do not apply to cloud VMs and would otherwise hide attach/watch/sync commands.
const t3PromptEnvelope =
  /(?:^|\n)<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/;
const t3RuntimeSuffix = /\s*<runtime_info>In case you're asked: you are running in T3 Code[\s\S]*$/;
const t3SenderPrefix = /^\[T3 Code: [^\n]+\]\r?\n\r?\n/;

export function unwrapClientPrompt(text: string): string {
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
  "install",
  "no-funnel",
  "no-service",
  "no-t3",
  "no-skills",
  "codex",
  "cursor",
  "jules",
  "copilot",
  "devin",
  "cloud",
  "discover",
  "all",
  "include-bridge",
]);

type FlagValue = string | number | boolean;
type ParsedFlags = Record<string, FlagValue | undefined>;

function parseFlags(argv: string[]): { positionals: string[]; flags: ParsedFlags } {
  const positionals: string[] = [];
  const flags: ParsedFlags = {};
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

function stringFlag(flags: ParsedFlags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const [command, ...rest] = process.argv.slice(2);

if (command === "--help" || command === "-h" || !command) {
  console.log(usage);
} else if (command === "--version" || command === "-v") {
  console.log(version);
} else if (isProviderName(command) && rest.length === 1 && rest[0] === "--login") {
  await runProviderLogin(command);
} else if (isProviderName(command) && rest.length === 0) {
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
  await runSetup(rest);
} else if (command === "doctor") {
  await runDoctorCommand(rest);
} else if (command === "t3-provider") {
  const id = await detectT3ClaudeCloudProvider();
  if (id) console.log(id);
  else process.exitCode = 1;
} else {
  console.error(usage);
  process.exitCode = 2;
}

async function resolveAndUpsert(
  remoteId: string,
  flags: ParsedFlags,
  sessions: Sessions,
): Promise<{ session: SessionRecord; created: boolean; statusChanged: boolean }> {
  const claudeBin = process.env.CLOUD_ACP_CLAUDE_BIN || "claude";
  let repo = parseRepoSlug(stringFlag(flags, "repo") || "");
  const cwdFlag = stringFlag(flags, "cwd");
  let cwd = cwdFlag ? resolve(cwdFlag) : null;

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
    title: stringFlag(flags, "title"),
    status: stringFlag(flags, "status"),
    url: claudeLink(remoteId),
  });
}

async function runRelay(argv: string[]): Promise<void> {
  const { positionals, flags } = parseFlags(argv);
  const subcommand = positionals[0];
  const root = stateRoot();
  const host = stringFlag(flags, "host") || DEFAULT_RELAY_HOST;
  const port = Number(flags.port || process.env.CLOUD_ACP_RELAY_PORT || DEFAULT_RELAY_PORT);

  if (subcommand === "install") {
    const result = await installRelayService({ stateRoot: root, port, dryRun: Boolean(flags["dry-run"]) });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (result.servicePath) console.log(`Installed relay service: ${result.servicePath}`);
    else console.error(result.reason || "Could not install relay service");
    return;
  }

  if (subcommand === "uninstall") {
    const result = await uninstallRelayService();
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.removed ? `Removed relay service: ${result.removed}` : "No relay service removed.");
    return;
  }

  if (subcommand === "status") {
    const secret = await readRelaySecret(root);
    const base = process.env.CLOUD_ACP_RELAY_URL || `http://${host}:${port}`;
    try {
      const res = await fetch(secret ? `${base}/internal/status` : `${base}/health`, {
        headers: secret ? { "x-cloud-acp-secret": secret } : {},
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const status = (await res.json()) as {
        subscribers?: number;
        pendingPermissions?: number;
        sessions?: unknown[];
      };
      if (flags.json) console.log(JSON.stringify(status, null, 2));
      else console.log(`Relay running at ${base} (${status.subscribers ?? 0} watching, ${status.pendingPermissions ?? 0} pending approvals, ${status.sessions?.length ?? 0} recent sessions)`);
    } catch (error) {
      if (flags.json) console.log(JSON.stringify({ ok: false, error: errorMessage(error) }));
      else console.error(`Relay not reachable at ${base}: ${errorMessage(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  const secret = await loadOrCreateRelaySecret(root);
  if (flags["print-config"]) {
    const funnel = await detectTailscaleFunnel();
    const publicUrl = process.env.CLOUD_ACP_HOOK_URL || (funnel.active ? funnel.url : "<your-https-tunnel-url>");
    console.log(`Relay listen:  http://${host}:${port}`);
    console.log(`Secret file:   ${relaySecretPath(root)}`);
    console.log("\nClaude Cloud Environment variables (claude.ai/code -> Environment settings):");
    console.log(`  CLOUD_ACP_HOOK_URL=${publicUrl}`);
    console.log(`  CLOUD_ACP_HOOK_SECRET=${secret}`);
    return;
  }

  const claudeBin = await resolveClaudeBinary(process.env);
  const relay = createRelayServer({
    secret,
    claudeBin,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    env: process.env,
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    relay.server.once("error", rejectListen);
    relay.server.listen(port, host, () => resolveListen());
  });
  const addr = relay.server.address() as AddressInfo;
  console.error(`cloud-acp relay ${version} listening on http://${host}:${addr.port} (secret: ${relaySecretPath(root)})`);

  const shutdown = (): void => {
    relay.closeAll();
    relay.server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function runInitHooks(argv: string[]): Promise<void> {
  const { positionals, flags } = parseFlags(argv);
  const targetDir = resolve(positionals[0] || process.cwd());
  const root = stateRoot();
  const secret = await loadOrCreateRelaySecret(root);
  const result = await installHooksInRepo(targetDir);
  const funnel = await detectTailscaleFunnel();
  const publicUrl = process.env.CLOUD_ACP_HOOK_URL || (funnel.active ? funnel.url : "<your-https-relay-url>");

  if (flags.json) {
    console.log(JSON.stringify({ ...result, secretFile: relaySecretPath(root), publicUrl }, null, 2));
    return;
  }
  console.log(`Installed cloud-acp hooks in ${targetDir}:`);
  console.log(`  script:   ${result.scriptPath}`);
  console.log(`  settings: ${result.settingsPath}`);
  console.log(`  events:   ${result.events.join(", ")}`);
  if (result.gitignoreUpdated) {
    console.log(`  gitignore: unignored ${result.addedRules.join(", ")}`);
  }
  console.log("\nThese files contain no secrets or URLs and no-op locally (CLAUDE_CODE_REMOTE != true).");
  console.log("Set these in your Claude Cloud Environment variables (claude.ai/code):");
  console.log(`  CLOUD_ACP_HOOK_URL=${publicUrl}`);
  console.log(`  CLOUD_ACP_HOOK_SECRET=${secret}`);
}

async function runRegister(argv: string[]): Promise<void> {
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
  console.log(`  link:  ${claudeLink(session.remoteId!)}`);
}

async function runOpen(argv: string[]): Promise<void> {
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
    providerId: stringFlag(flags, "provider"),
    model: stringFlag(flags, "model"),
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

async function runWatchGithub(argv: string[]): Promise<void> {
  const { positionals, flags } = parseFlags(argv);
  const sessions = new Sessions(join(stateRoot(), "claude"));
  const runOnce = async (): Promise<void> => {
    const cwdFlag = stringFlag(flags, "cwd");
    const out = await syncGithubCloudSessions({
      sessions,
      repo: positionals[0] || stringFlag(flags, "repo"),
      cwd: cwdFlag ? resolve(cwdFlag) : undefined,
      workflow: stringFlag(flags, "workflow"),
      failuresOnly: Boolean(flags["failures-only"]),
      includeIssues: Boolean(flags.issues),
      limit: flags.limit ? Number(flags.limit) : 5,
      openInT3: !flags["register-only"],
      providerId: stringFlag(flags, "provider"),
      model: stringFlag(flags, "model"),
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

async function runFetch(argv: string[]): Promise<void> {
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
  const cwdFlag = stringFlag(flags, "cwd");
  let cwd = cwdFlag ? resolve(cwdFlag) : existing?.cwd ?? null;
  let repo = existing?.repo ?? null;

  if (!cwd) {
    const resolved = await resolveSessionWorkspace(
      { cwd: null, remoteId, repo },
      { claudeBin, searchRoots: defaultWorkspaceRoots() },
    );
    cwd = resolved.cwd;
    repo = resolved.repo ?? repo;
  }

  let transcript;
  try {
    transcript = await fetchClaudeTranscript({
      remoteId,
      cwd: cwd ?? undefined,
      claudeBin,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
      mediaDir: sessions.mediaDirectory,
    });
  } catch (error) {
    if (!cwd) {
      console.error(
        repo
          ? `Session ${remoteId} belongs to ${repo}, but no local checkout was found. Pass --cwd <path>.`
          : `Could not fetch ${remoteId} without a local checkout (${errorMessage(error)}). Pass --cwd <path>.`,
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  await sessions.saveTranscript(remoteId, transcript);
  await sessions.upsertRemote("claude", {
    remoteId,
    cwd: cwd ?? undefined,
    repo: transcript.repo ?? repo ?? undefined,
    branch: transcript.branch ?? undefined,
    status: transcript.requiresAction ? "requires_action" : (transcript.status ?? undefined),
    title: existing?.title || transcript.title || undefined,
    url: claudeLink(remoteId),
  });

  if (flags.json) {
    console.log(JSON.stringify(transcript, null, 2));
  } else {
    console.log(formatTranscriptForTerminal(transcript));
  }
}

async function runList(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const rawProvider = stringFlag(flags, "provider") || "claude";
  const cwdFlag = stringFlag(flags, "cwd");
  const cwdFilter = cwdFlag ? resolve(cwdFlag) : null;

  let targets: ProviderName[];
  if (rawProvider === "all") {
    targets = [...PROVIDER_NAMES];
  } else if (isProviderName(rawProvider)) {
    targets = [rawProvider];
  } else {
    console.error(`Unknown provider '${rawProvider}'. Expected one of: ${PROVIDER_NAMES.join(", ")}, all`);
    process.exitCode = 2;
    return;
  }

  if (flags.cloud) {
    const collected: RemoteSessionSummary[] = [];
    for (const name of targets) {
      const impl = getProvider(name);
      if (!impl.listRemoteSessions) {
        if (targets.length === 1) {
          console.error(`${impl.title} does not expose a remote session list API/CLI.`);
          process.exitCode = 1;
          return;
        }
        continue;
      }
      if (targets.length > 1) {
        const status = await impl.checkStatus(process.env);
        if (!status.configured) continue;
      }
      const items = await impl.listRemoteSessions({
        env: process.env,
        cwd: cwdFilter,
        includeArchived: Boolean(flags.all),
        includeBridge: Boolean(flags["include-bridge"]),
      });
      collected.push(...items);
    }

    if (flags.json) {
      console.log(JSON.stringify({ sessions: collected }, null, 2));
      return;
    }
    if (collected.length === 0) {
      const label = targets.length === 1 ? getProvider(targets[0]).title : "configured providers";
      console.log(flags.all ? `No ${label} sessions found.` : `No active ${label} sessions found (pass --all to include archived).`);
      return;
    }
    for (const item of collected) {
      const badge = item.requiresAction ? "requires_action" : item.status;
      const prefix = targets.length > 1 ? `[${item.provider}] ` : "";
      const meta = [item.repo || "no-repo", item.branch || null, item.model || null, item.prUrl || null]
        .filter(Boolean)
        .join(", ");
      console.log(`${prefix}${item.remoteId}  [${badge}] ${item.title || "(untitled)"}  (${meta})  ${item.url || ""}`.trimEnd());
    }
    return;
  }

  const allLocal: Array<SessionRecord & { provider: ProviderName }> = [];
  for (const name of targets) {
    const sessions = new Sessions(join(stateRoot(), name));
    const items = (await sessions.all()).filter(
      (session) => session.remoteId && (!cwdFilter || (session.cwd && resolve(session.cwd) === cwdFilter)),
    );
    for (const item of items) allLocal.push({ ...item, provider: name });
  }
  allLocal.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  if (flags.json) {
    console.log(JSON.stringify({ sessions: allLocal }, null, 2));
    return;
  }
  if (allLocal.length === 0) {
    const label = targets.length === 1 ? getProvider(targets[0]).title : "any provider";
    console.log(`No registered ${label} sessions. Pass --cloud to query remote sessions directly.`);
    return;
  }
  for (const session of allLocal) {
    const prefix = targets.length > 1 ? `[${session.provider}] ` : "";
    const status = session.status ? `[${session.status}] ` : "";
    const thread = session.t3ThreadId ? `t3:${session.t3ThreadId}` : "not-in-t3";
    const repo = session.repo || (session.cwd ? basename(session.cwd) : "unresolved");
    console.log(`${prefix}${session.remoteId}  ${status}${session.title || "(untitled)"}  (${repo}, ${thread})`);
  }
}

async function runSync(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const sessions = new Sessions(join(stateRoot(), "claude"));
  const claudeBin = process.env.CLOUD_ACP_CLAUDE_BIN || "claude";
  const runOnce = async (): Promise<void> => {
    let discovery = null;
    if (flags.discover) {
      discovery = await discoverCloudSessions({
        sessions,
        claudeBin,
        claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
        searchRoots: defaultWorkspaceRoots(),
        includeArchived: Boolean(flags.all),
        includeBridge: Boolean(flags["include-bridge"]),
        cwdFilter: stringFlag(flags, "cwd"),
        upsert: !flags["dry-run"],
      });
    }
    const discoveredIds = discovery ? new Set(discovery.cloudSessions.map((item) => item.remoteId)) : undefined;
    const results = await syncSessionsToT3({
      sessions,
      providerId: stringFlag(flags, "provider"),
      model: stringFlag(flags, "model"),
      t3Bin: process.env.CLOUD_ACP_T3_BIN || "t3",
      claudeBin,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
      discoveredIds,
      cwdFilter: stringFlag(flags, "cwd"),
      force: Boolean(flags.force),
      dryRun: Boolean(flags["dry-run"]),
      searchRoots: defaultWorkspaceRoots(),
    });
    if (flags["dry-run"] && discovery?.matched?.length) {
      const seen = new Set(results.map((item) => item.remoteId));
      for (const remote of discovery.matched) {
        if (seen.has(remote.remoteId)) continue;
        results.push({
          remoteId: remote.remoteId,
          cwd: remote.cwd,
          title: remote.title,
          action: "would_discover",
        });
      }
    }
    if (flags.json) {
      console.log(JSON.stringify(discovery ? { discovered: discovery.matched.length, unmatched: discovery.unmatched.length, results } : { results }, null, 2));
    } else {
      if (discovery) {
        console.log(`Discovered ${discovery.matched.length} active Claude Cloud session(s) matching local repos (${discovery.unmatched.length} without a local checkout).`);
      }
      if (results.length === 0) {
        console.log("No registered Claude Cloud sessions to sync.");
      } else {
        for (const item of results) {
          const extra = item.threadId ? ` (${item.threadId})` : item.reason ? ` (${item.reason})` : item.error ? ` (${item.error})` : "";
          console.log(`${item.action.padEnd(12)} ${item.remoteId}  ${item.title || ""}${extra}`);
        }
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

async function probeBinary(bin: string, args: string[] = ["--version"]): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout } = await execFile(bin, args, { timeout: 5000 });
    return { ok: true, output: stdout.trim().split(/\r?\n/)[0] || "installed" };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return { ok: false, output: err.code === "ENOENT" ? "not found" : errorMessage(error) };
  }
}

async function runDoctorCommand(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const cwdFlag = stringFlag(flags, "cwd");
  const report = await runDoctor({
    cwd: cwdFlag ? resolve(cwdFlag) : process.cwd(),
    stateRoot: stateRoot(),
    port: Number(flags.port || process.env.CLOUD_ACP_RELAY_PORT || DEFAULT_RELAY_PORT),
  });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`cloud-acp ${version} doctor\n`);
    for (const check of report.checks) {
      console.log(`  [${check.ok ? "ok" : "!!"}] ${check.name.padEnd(13)} ${check.detail}`);
    }
    if (report.providers.length > 0) {
      console.log("\nCloud providers:");
      for (const p of report.providers) {
        const badge = p.ready ? (p.configured ? "ok" : "..") : (p.configured ? "!!" : "--");
        console.log(`  [${badge}] ${p.provider.padEnd(13)} ${p.detail}`);
      }
    }
    if (report.prunedEmptySessions > 0) {
      console.log(`\nCleaned up ${report.prunedEmptySessions} empty session probe file(s).`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}

function parseSelectedProviders(flags: ParsedFlags): ProviderName[] | undefined {
  const raw = stringFlag(flags, "providers");
  const selected = new Set<ProviderName>();
  if (raw) {
    for (const part of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (!isProviderName(part)) {
        throw new Error(`Unknown provider '${part}' in --providers. Valid: ${PROVIDER_NAMES.join(", ")}`);
      }
      selected.add(part);
    }
  }
  for (const name of ["codex", "cursor", "jules", "copilot", "devin"] as const) {
    if (flags[name]) {
      if (selected.size === 0) selected.add("claude");
      selected.add(name);
    }
  }
  return selected.size > 0 ? [...selected] : undefined;
}

async function runSetup(argv: string[] = []): Promise<void> {
  const { flags } = parseFlags(argv);
  const root = stateRoot();
  const port = Number(flags.port || process.env.CLOUD_ACP_RELAY_PORT || DEFAULT_RELAY_PORT);

  if (flags.install) {
    const dryRun = Boolean(flags["dry-run"]);
    const includeProviders = parseSelectedProviders(flags);
    const secret = await loadOrCreateRelaySecret(root);
    const service = flags["no-service"]
      ? { skipped: true as const }
      : await installRelayService({ stateRoot: root, port, dryRun });
    const funnel = flags["no-funnel"] || dryRun
      ? await detectTailscaleFunnel()
      : await configureTailscaleFunnel({ relayPort: port }).catch((error: unknown) => ({
          configured: false,
          active: false,
          url: null as string | null,
          error: errorMessage(error),
        }));
    const t3 = flags["no-t3"]
      ? { skipped: true as const }
      : await configureT3CodeProvider({
          relayPort: port,
          includeCodex: Boolean(flags.codex),
          includeProviders,
          dryRun,
        });
    const skills = flags["no-skills"]
      ? { skipped: true as const }
      : await installBundledSkills({ force: Boolean(flags.force), dryRun });
    const sessions = new Sessions(join(root, "claude"));
    const pruned = dryRun ? 0 : await sessions.pruneEmpty();

    const summary = {
      version,
      dryRun,
      secretFile: relaySecretPath(root),
      service,
      funnel,
      t3,
      skills,
      prunedEmptySessions: pruned,
      publicUrl: process.env.CLOUD_ACP_HOOK_URL || (funnel?.active ? funnel.url : null),
    };
    if (flags.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log(`cloud-acp ${version} automated setup${dryRun ? " (dry-run)" : ""}\n`);
    console.log(`  relay secret:   ${relaySecretPath(root)}`);
    console.log(`  relay service:  ${"skipped" in service ? "skipped" : (service.servicePath || service.reason || "unavailable")}`);
    console.log(`  HTTPS funnel:   ${summary.publicUrl || "not active (run `tailscale funnel --bg --https=10000 http://127.0.0.1:" + port + "` or `cloudflared tunnel --url http://127.0.0.1:" + port + "`)"}`);
    if ("skipped" in t3) {
      console.log("  T3 providers:   skipped");
    } else if (t3.registeredProviders && Object.keys(t3.registeredProviders).length > 0) {
      const list = Object.entries(t3.registeredProviders).map(([name, id]) => `${name}=${id}`).join(", ");
      console.log(`  T3 providers:   ${list} (${t3.settingsPath})`);
      if (t3.skippedProviders?.length) {
        console.log(`  skipped:        ${t3.skippedProviders.map((s) => `${s.provider} (${s.reason})`).join(", ")}`);
      }
    } else {
      console.log(`  T3 providers:   ${t3.reason || "none registered"}`);
    }
    console.log(`  agent skills:   ${!("installed" in skills) ? "skipped" : `${skills.installed.length} installed, ${skills.skipped.length} kept`}`);
    if (pruned > 0) console.log(`  pruned probes:  ${pruned}`);

    console.log("\nFinal step (once per Claude Cloud Environment at https://claude.ai/code -> Environment settings):");
    console.log(`  CLOUD_ACP_HOOK_URL=${summary.publicUrl || "<your-https-tunnel-url>"}`);
    console.log(`  CLOUD_ACP_HOOK_SECRET=${secret}`);
    console.log("\nThen run `cloud-acp init-hooks` inside any git repo and commit/push the secret-free hook files.");
    return;
  }

  const t3Bin = process.env.CLOUD_ACP_T3_BIN || "t3";
  const ghBin = process.env.CLOUD_ACP_GH_BIN || "gh";

  const [providerStatuses, t3Ver, ghVer, t3Provider] = await Promise.all([
    Promise.all(PROVIDER_NAMES.map((name) => getProvider(name).checkStatus(process.env))),
    probeBinary(t3Bin),
    probeBinary(ghBin),
    detectT3ClaudeCloudProvider(),
  ]);

  const cliPath = fileURLToPath(import.meta.url);
  console.log(`cloud-acp ${version} setup check\n`);
  console.log(`  node:        ${process.version} (${process.execPath})`);
  for (const status of providerStatuses) {
    console.log(`  ${(status.provider + ":").padEnd(12)} ${status.detail}`);
  }
  console.log(`  t3 CLI:      ${t3Ver.ok ? t3Ver.output : "not installed (optional, for `cloud-acp open/sync/watch-github`)"}`);
  console.log(`  gh CLI:      ${ghVer.ok ? ghVer.output : "not installed (optional, for `cloud-acp watch-github` and Copilot)"}`);
  console.log(`  T3 provider: ${t3Provider || "not configured yet"}\n`);
  console.log("Run `cloud-acp setup --install` to configure the relay, Tailscale Funnel, T3 Code providers, and agent skills.");
  console.log("Pass `--codex`, `--cursor`, `--jules`, `--copilot`, `--devin`, or `--providers <list>` to register extra providers.\n");

  console.log("T3 Code (Settings -> Providers -> Add provider -> Show more -> Local ACP command):");
  console.log(`  Executable: ${process.execPath}`);
  console.log(`  Arguments:  ${cliPath}, claude  (or codex, cursor, jules, copilot, devin)`);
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

async function runProviderLogin(provider: ProviderName): Promise<void> {
  const impl = getProvider(provider);
  if (!impl.runLogin) {
    console.error(`${impl.title} authenticates via environment variable (no interactive terminal login). See docs/providers.md.`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = await impl.runLogin(process.env);
}

async function serve(provider: ProviderName): Promise<void> {
  const impl = getProvider(provider);
  const sessions = new Sessions(join(stateRoot(), provider));
  const active = new Map<string, { controller: AbortController; session: Promise<SessionRecord> }>();
  let clientShowsForms = false;

  function validateWorkspace({ cwd }: { cwd: string }): string {
    if (!isAbsolute(cwd)) throw acp.RequestError.invalidParams(undefined, "Expected an absolute workspace path");
    return resolve(cwd);
  }

  async function getSession(sessionId: string): Promise<SessionRecord> {
    const session = await sessions.get(sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(sessionId);
    return session;
  }

  const agent = acp.agent({ name: "cloud-acp" })
    .onRequest("initialize", ({ params }) => {
      clientShowsForms = Boolean(params?.clientCapabilities?.elicitation?.form);
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentInfo: { name: "cloud-acp", title: impl.title, version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {} },
          ...(impl.shareImages ? { promptCapabilities: { image: true } } : {}),
        },
        authMethods: impl.buildAuthMethods(params?.clientCapabilities, process.env),
      };
    })
    .onRequest("session/new", async ({ params }) => {
      const session = await sessions.create(validateWorkspace(params));
      return {
        sessionId: session.sessionId,
        ...(await impl.buildSessionConfig(session, process.env)),
      };
    })
    .onRequest("session/list", async ({ params }) => {
      const cwd = params.cwd ? validateWorkspace({ cwd: params.cwd }) : undefined;
      await impl.discoverIntoSessions?.({ sessions, cwdFilter: cwd, env: process.env });
      return { sessions: await sessions.list(cwd) };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const cwd = validateWorkspace(params);
      const session = await getSession(params.sessionId);
      if (cwd !== session.cwd) throw acp.RequestError.invalidParams(undefined, "Session belongs to a different workspace");
      const emitUpdate = (update: acp.SessionUpdate) => client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update,
      });
      await impl.loadSession({
        session,
        sessions,
        emitUpdate,
        env: process.env,
      });
      return impl.buildSessionConfig(session, process.env);
    })
    .onRequest("session/resume", async ({ params }) => {
      const cwd = validateWorkspace(params);
      const session = await getSession(params.sessionId);
      if (cwd !== session.cwd) throw acp.RequestError.invalidParams(undefined, "Session belongs to a different workspace");
      return impl.buildSessionConfig(session, process.env);
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      // A running turn saves its own record, so the pick goes into that one.
      const session = await (active.get(params.sessionId)?.session ?? getSession(params.sessionId));
      try {
        const updated = await impl.applyConfigOption(session, params.configId, params.value, process.env);
        await sessions.save(session);
        return { configOptions: updated.configOptions };
      } catch (error) {
        throw acp.RequestError.invalidParams(undefined, errorMessage(error));
      }
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const { sessionId, prompt } = params;
      if (active.has(sessionId)) {
        throw acp.RequestError.invalidParams(undefined, "This session already has a prompt in progress");
      }
      const images = prompt.filter((block): block is Extract<acp.ContentBlock, { type: "image" }> => block.type === "image");
      if (prompt.some((block) => block.type !== "text" && !(block.type === "image" && impl.shareImages))) {
        throw acp.RequestError.invalidParams(undefined, `Cloud ACP accepts ${impl.shareImages ? "text and image" : "text"} prompts only`);
      }
      const rawText = prompt
        .filter((block): block is Extract<acp.ContentBlock, { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const text = unwrapClientPrompt(rawText);
      if (!text.trim() && images.length === 0) throw acp.RequestError.invalidParams(undefined, "Expected a non-empty prompt");

      const controller = new AbortController();
      const loading = getSession(sessionId);
      active.set(sessionId, { controller, session: loading });
      try {
        const session = await loading;
        const sessionCwd = session.cwd;
        if (!sessionCwd) {
          throw acp.RequestError.invalidParams(undefined, "Session has no workspace path");
        }
        const emitUpdate = (update: acp.SessionUpdate) => client.notify(acp.methods.client.session.update, {
          sessionId,
          update,
        });
        const emit = (chunk: string) => emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        });
        const requestPermission = (request: Omit<acp.RequestPermissionRequest, "sessionId">) =>
          client.request(acp.methods.client.session.requestPermission, {
            sessionId,
            ...request,
          });
        const requestForm = (message: string, requestedSchema: acp.ElicitationSchema) =>
          client.request(
            acp.methods.client.elicitation.create,
            { mode: "form", sessionId, message, requestedSchema },
            { cancellationSignal: controller.signal, stopWaitingOnCancel: true },
          );
        const shared = images.length > 0 ? await impl.shareImages!(sessionCwd, images, controller.signal) : undefined;
        await impl.run({
          cwd: sessionCwd,
          remoteId: session.remoteId,
          session,
          mediaDir: sessions.mediaDirectory,
          signal: controller.signal,
          prompt: shared ? `${text.trim() || "See the attached image."}\n\n${shared.note}` : text,
          emit,
          emitUpdate,
          requestPermission,
          requestForm: clientShowsForms ? requestForm : undefined,
          getTranscript: (remoteId) => sessions.getTranscript(remoteId),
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
              session.title = `${basename(sessionCwd)} / ${remoteId.slice(-8)}`;
            }
            session.updatedAt = new Date().toISOString();
            await sessions.save(session);
          },
        }, process.env);
        // Without waiting for the reply, the session may not have read them yet.
        if (process.env.CLOUD_ACP_WAIT_REPLY !== "0") await shared?.remove();
        session.updatedAt = new Date().toISOString();
        await sessions.save(session);
        return { stopReason: "end_turn" as const };
      } catch (error) {
        if (controller.signal.aborted) return { stopReason: "cancelled" as const };
        if (error instanceof acp.RequestError) throw error;
        throw acp.RequestError.internalError(undefined, errorMessage(error));
      } finally {
        active.delete(sessionId);
      }
    })
    .onNotification("session/cancel", ({ params }) => {
      active.get(params.sessionId)?.controller.abort();
    });

  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
  const connection = agent.connect(stream);
  const disconnect = (): void => {
    for (const { controller } of active.values()) controller.abort();
  };
  connection.signal.addEventListener("abort", disconnect, { once: true });
  await connection.closed;
}
