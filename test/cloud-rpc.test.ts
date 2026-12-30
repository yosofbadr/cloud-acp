import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import {
  CloudControlTimeoutError,
  createPersistentClaudeRpc,
  getCloudSession,
  getCloudSessionTranscript,
  listCloudSessions,
  sanitizeClaudeRpcEnv,
} from "../dist/claude-cloud-client.js";
import { fetchClaudeTranscript, resolveRepoForSession } from "../dist/claude-transcript.js";
import {
  applyClaudeConfigOption,
  applyCodexConfigOption,
  buildClaudeSessionConfig,
  buildCodexSessionConfig,
  checkLocalGitCloudNotice,
  sessionNameFromPrompt,
} from "../dist/providers.js";
import { Sessions, type SessionRecord } from "../dist/sessions.js";
import { discoverCloudSessions } from "../dist/t3-sync.js";

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./provider-fixture.js", import.meta.url));

async function makeTempDir(t: TestContext, prefix = "cloud-acp-rpc-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function initDemoRepo(dir: string, slug = "example/demo-repo"): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFile("git", ["init", "-q", "-b", "main", dir]);
  await execFile("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  await execFile("git", ["-C", dir, "config", "user.name", "Test User"]);
  await execFile("git", ["-C", dir, "remote", "add", "origin", `https://github.com/${slug}.git`]);
  await writeFile(join(dir, "README.md"), "# Demo\n", "utf8");
  await execFile("git", ["-C", dir, "add", "README.md"]);
  await execFile("git", ["-C", dir, "commit", "-q", "-m", "init"]);
}

test("sanitizeClaudeRpcEnv strips parent Claude/Anthropic vars while keeping config dir", () => {
  const clean = sanitizeClaudeRpcEnv(
    {
      PATH: "/usr/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_GIT_BASH_PATH: "/bin/bash",
      ANTHROPIC_API_KEY: "sk-test",
      CLAUDE_CONFIG_DIR: "/Users/user/.claude-alt",
    },
  );
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.CLAUDECODE, undefined);
  assert.equal(clean.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(clean.ANTHROPIC_API_KEY, undefined);
  assert.equal(clean.CLAUDE_CODE_GIT_BASH_PATH, "/bin/bash");
  assert.equal(clean.CLAUDE_CONFIG_DIR, "/Users/user/.claude-alt");
});

test("listCloudSessions paginates, filters bridge/archived by default, and decodes requires_action", async () => {
  const env = { ...process.env, CLOUD_ACP_FIXTURE_CLOUD_RPC: "1" };

  const active = await listCloudSessions({ claudeBin: fixture, env });
  assert.equal(active.length, 1);
  assert.equal(active[0].remoteId, "session_CloudActive1");
  assert.equal(active[0].requiresAction, true);
  assert.equal(active[0].repo, "example/demo-repo");
  assert.equal(active[0].branch, "claude/mobile-fix-v2");
  assert.equal(active[0].model, "claude-opus-5-6");

  const withArchived = await listCloudSessions({ claudeBin: fixture, env, includeArchived: true });
  assert.deepEqual(withArchived.map((s) => s.remoteId), ["session_CloudActive1", "session_Archived1"]);

  const all = await listCloudSessions({ claudeBin: fixture, env, includeArchived: true, includeBridge: true });
  assert.equal(all.length, 3);
});

test("getCloudSession, getCloudSessionTranscript, and fetchClaudeTranscript use fast RPC and fall back to teleport", async (t) => {
  const root = await makeTempDir(t);
  const repoDir = join(root, "demo-repo");
  await initDemoRepo(repoDir);
  const rpcEnv = { ...process.env, CLOUD_ACP_FIXTURE_CLOUD_RPC: "1" };

  const detail = await getCloudSession("session_CloudActive1", { claudeBin: fixture, env: rpcEnv });
  assert.equal(detail.remoteId, "session_CloudActive1");
  assert.equal(detail.branch, "claude/mobile-fix-v2");
  assert.equal(detail.requiresAction, true);

  const repo = await resolveRepoForSession("session_CloudActive1", { claudeBin: fixture, env: rpcEnv });
  assert.equal(repo, "example/demo-repo");

  const raw = await getCloudSessionTranscript("session_CloudActive1", { claudeBin: fixture, env: rpcEnv });
  assert.equal(raw.entries.length, 2);

  const rpcTranscript = await fetchClaudeTranscript({
    remoteId: "session_CloudActive1",
    claudeBin: fixture,
    env: rpcEnv,
  });
  assert.equal(rpcTranscript.source, "cloud_rpc");
  assert.equal(rpcTranscript.requiresAction, true);
  assert.equal(rpcTranscript.turnComplete, false);
  assert.equal(rpcTranscript.branch, "claude/mobile-fix-v2");
  assert.equal(rpcTranscript.events.length, 2);

  const configDir = join(root, "claude-config");
  const fallbackTranscript = await fetchClaudeTranscript({
    remoteId: "session_Test123",
    cwd: repoDir,
    claudeBin: fixture,
    claudeConfigDir: configDir,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
  });
  assert.equal(fallbackTranscript.source, "teleport");
  assert.equal(fallbackTranscript.repo, "example/demo-repo");
  assert.equal(fallbackTranscript.branch, "main");
  assert.equal(fallbackTranscript.turnComplete, true);
  assert.ok(fallbackTranscript.events.some((e) => e.kind === "assistant" && e.text.includes("FINISHED")));
});

test("discoverCloudSessions, list --cloud, sync --discover --dry-run, and ACP session/list discover active cloud sessions", async (t) => {
  const root = await makeTempDir(t);
  const workspaces = join(root, "workspaces");
  const repoDir = join(workspaces, "demo-repo");
  const stateDir = join(root, "state");
  await initDemoRepo(repoDir);

  const env = {
    ...process.env,
    CLOUD_ACP_STATE_DIR: stateDir,
    CLOUD_ACP_CLAUDE_BIN: fixture,
    CLOUD_ACP_WORKSPACE_ROOTS: workspaces,
    CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
  };

  const listOut = await execFile(process.execPath, [cli, "list", "--cloud", "--json"], { env });
  const listParsed = JSON.parse(listOut.stdout) as { sessions: Array<{ remoteId: string }> };
  assert.equal(listParsed.sessions.length, 1);
  assert.equal(listParsed.sessions[0].remoteId, "session_CloudActive1");

  const syncOut = await execFile(process.execPath, [cli, "sync", "--discover", "--dry-run", "--json"], { env });
  const syncParsed = JSON.parse(syncOut.stdout) as {
    discovered: number;
    results: Array<{ remoteId: string; action: string }>;
  };
  assert.equal(syncParsed.discovered, 1);
  assert.equal(syncParsed.results.some((r) => r.remoteId === "session_CloudActive1" && r.action === "would_discover"), true);

  const sessions = new Sessions(join(stateDir, "claude"));
  const disc = await discoverCloudSessions({
    sessions,
    claudeBin: fixture,
    searchRoots: [workspaces],
    env,
  });
  assert.equal(disc.matched.length, 1);
  assert.equal(disc.matched[0].cwd, repoDir);

  const child = spawn(process.execPath, [cli, "claude"], {
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const connection = acp.client({ name: "cloud-acp-test" })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const listed = await connection.agent.request("session/list", { cwd: repoDir });
  assert.equal(listed.sessions.length, 1);
  assert.match(listed.sessions[0].title || "", /^\[needs approval\] Fix mobile layout/);
  child.stdin.end();
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("Claude environment option, session naming, upfront git notice, and Codex config options work", async (t) => {
  assert.equal(sessionNameFromPrompt("# Fix bug\nmore details"), "Fix bug");
  assert.equal(sessionNameFromPrompt("Act as the general sub-agent for this task.\n\nTask: Fix the login form"), "Fix the login form");
  assert.ok(sessionNameFromPrompt("a".repeat(80))?.endsWith("..."));

  const claudeEnv = { CLOUD_ACP_CLAUDE_ENVS: "ccpool_prod=Prod Runner,ccpool_dev=Dev Runner" };
  const claudeSession: Partial<SessionRecord> = {};
  const claudeCfg = buildClaudeSessionConfig(claudeSession, claudeEnv);
  const envOpt = claudeCfg.configOptions.find((opt) => opt.id === "environment");
  assert.ok(envOpt && envOpt.type === "select");
  assert.equal(envOpt.options.length, 3);
  const updatedClaude = applyClaudeConfigOption(claudeSession, "environment", "ccpool_prod", claudeEnv);
  assert.equal(updatedClaude.configOptions.find((opt) => opt.id === "environment")?.currentValue, "ccpool_prod");

  const root = await makeTempDir(t);
  const repoDir = join(root, "dirty-repo");
  await initDemoRepo(repoDir);
  assert.equal(await checkLocalGitCloudNotice(repoDir), null);
  await writeFile(join(repoDir, "README.md"), "# Modified locally\n", "utf8");
  const notice = await checkLocalGitCloudNotice(repoDir);
  assert.match(notice || "", /1 uncommitted tracked file/);

  const codexEnv = {
    ...process.env,
    CLOUD_ACP_STATE_DIR: join(root, "codex-state"),
    CLOUD_ACP_CODEX_BIN: fixture,
    CLOUD_ACP_CODEX_MODELS: "gpt-5.4=GPT-5.4",
    CLOUD_ACP_CODEX_ENVS: "env_prod=Production",
    CLOUD_ACP_FIXTURE_ECHO_CODEX_ARGS: "1",
  };
  const codexSession: Partial<SessionRecord> = {};
  const codexCfg = buildCodexSessionConfig(codexSession, codexEnv);
  assert.deepEqual(codexCfg.configOptions.map((o) => o.id), ["model", "thought_level", "environment"]);
  applyCodexConfigOption(codexSession, "model", "gpt-5.4", codexEnv);
  applyCodexConfigOption(codexSession, "thought_level", "xhigh", codexEnv);
  applyCodexConfigOption(codexSession, "environment", "env_prod", codexEnv);
  assert.equal(codexSession.selectedModel, "gpt-5.4");
  assert.equal(codexSession.selectedEffort, "xhigh");
  assert.equal(codexSession.selectedEnvironment, "env_prod");

  const child = spawn(process.execPath, [cli, "codex"], {
    env: codexEnv,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const chunks: string[] = [];
  const connection = acp.client({ name: "cloud-acp-test" })
    .onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        chunks.push(params.update.content.text);
      }
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const created = await connection.agent.request("session/new", { cwd: repoDir, mcpServers: [] });
  assert.equal(created.configOptions?.length, 3);
  await connection.agent.request("session/set_config_option", {
    sessionId: created.sessionId,
    configId: "model",
    value: "gpt-5.4",
  });
  await connection.agent.request("session/set_config_option", {
    sessionId: created.sessionId,
    configId: "thought_level",
    value: "xhigh",
  });
  await connection.agent.request("session/set_config_option", {
    sessionId: created.sessionId,
    configId: "environment",
    value: "env_prod",
  });
  await connection.agent.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "text", text: "Check tests" }],
  });
  assert.match(chunks.join(""), /--model","gpt-5\.4","--effort","xhigh","--env","env_prod"/);
  child.stdin.end();
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("RPC timeouts throw CloudControlTimeoutError and never fall back to --teleport", { timeout: 10_000 }, async (t) => {
  const root = await makeTempDir(t);
  const repoDir = join(root, "demo-repo");
  await initDemoRepo(repoDir);
  const teleportLog = join(root, "teleport.log");
  const env = {
    ...process.env,
    CLOUD_ACP_DISABLE_RELAY: "1",
    CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
    CLOUD_ACP_FIXTURE_RPC_HANG_SUBTYPE: "get_cloud_session",
    CLOUD_ACP_FIXTURE_TELEPORT_LOG: teleportLog,
    CLOUD_ACP_RPC_TIMEOUT_MS: "250",
  };

  await assert.rejects(
    fetchClaudeTranscript({
      remoteId: "session_CloudActive1",
      cwd: repoDir,
      claudeBin: fixture,
      env,
      useRelay: false,
    }),
    (error: unknown) => error instanceof CloudControlTimeoutError && /did not answer get_cloud_session/.test(error.message),
  );

  const teleported = await stat(teleportLog).catch(() => null);
  assert.equal(teleported, null, "RPC timeout must not trigger --teleport fallback");
});

test("createPersistentClaudeRpc reuses a single claude child across polls and recovers after a crash", { timeout: 10_000 }, async (t) => {
  const root = await makeTempDir(t);
  const spawnLog = join(root, "spawns.log");
  const stateFile = join(root, "state.json");
  await writeFile(stateFile, JSON.stringify({
    session: {
      id: "session_CloudPersist1",
      title: "Persistent RPC test",
      status: "running",
      lifecycle_status: "active",
      worker_status: "running",
      environment_kind: "anthropic_cloud",
      repository: { owner: "example", name: "demo-repo" },
      branch: "claude/persist-test",
      updated_at: "2026-12-26T20:00:00.000Z",
    },
    entries: [
      { type: "user", uuid: "u1", timestamp: "2026-12-26T20:00:00.000Z", sessionId: "vm-1", message: { role: "user", content: "Do work" } },
    ],
    failNext: [],
  }), "utf8");

  const env = {
    ...process.env,
    CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
    CLOUD_ACP_FIXTURE_RPC_SPAWN_LOG: spawnLog,
    CLOUD_ACP_FIXTURE_RPC_STATE_FILE: stateFile,
  };
  const rpc = createPersistentClaudeRpc({ claudeBin: fixture, env, idleTimeoutMs: 60_000 });
  t.after(() => rpc.close());

  const first = await getCloudSessionTranscript("session_CloudPersist1", { claudeBin: fixture, env, rpc });
  const second = await getCloudSessionTranscript("session_CloudPersist1", { claudeBin: fixture, env, rpc });
  assert.equal(first.entries.length, 1);
  assert.equal(second.entries.length, 1);
  const spawnsBeforeCrash = (await readFile(spawnLog, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(spawnsBeforeCrash.length, 1, "expected persistent RPC to reuse one child process");

  await writeFile(stateFile, JSON.stringify({
    session: {
      id: "session_CloudPersist1",
      title: "Persistent RPC test",
      status: "idle",
      lifecycle_status: "active",
      worker_status: "idle",
      environment_kind: "anthropic_cloud",
      repository: { owner: "example", name: "demo-repo" },
      branch: "claude/persist-test",
      updated_at: "2026-12-26T20:01:00.000Z",
    },
    entries: [
      { type: "user", uuid: "u1", timestamp: "2026-12-26T20:00:00.000Z", sessionId: "vm-1", message: { role: "user", content: "Do work" } },
      { type: "assistant", uuid: "a1", timestamp: "2026-12-26T20:01:00.000Z", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "Done." }] } },
    ],
    failNext: ["exit"],
  }), "utf8");

  await assert.rejects(
    getCloudSessionTranscript("session_CloudPersist1", { claudeBin: fixture, env, rpc }),
    /exited/,
  );

  const recovered = await getCloudSessionTranscript("session_CloudPersist1", { claudeBin: fixture, env, rpc });
  assert.equal(recovered.entries.length, 2);
  const spawnsAfterRecovery = (await readFile(spawnLog, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(spawnsAfterRecovery.length, 2, "expected persistent RPC to respawn once after child crash");
});

test("watcher survives >3 transient mid-watch RPC failures, skips idle rewrites, and recovers cleanly", { timeout: 15_000 }, async (t) => {
  const root = await makeTempDir(t);
  const repoDir = join(root, "demo-repo");
  const stateDir = join(root, "state");
  const stateFile = join(root, "rpc-state.json");
  const spawnLog = join(root, "spawns.log");
  await initDemoRepo(repoDir);

  const baseSession = {
    id: "session_CloudResilient1",
    title: "Resilient watch",
    status: "running",
    lifecycle_status: "active",
    worker_status: "running",
    environment_kind: "anthropic_cloud",
    repository: { owner: "example", name: "demo-repo" },
    branch: "claude/resilient-watch",
    updated_at: "2026-12-26T20:00:00.000Z",
  };
  await writeFile(stateFile, JSON.stringify({
    session: baseSession,
    entries: [
      { type: "user", uuid: "u1", timestamp: "2026-12-26T20:00:00.000Z", sessionId: "vm-res-1", message: { role: "user", content: "Long task" } },
    ],
    failNext: [],
  }), "utf8");

  const child = spawn(process.execPath, [cli, "claude"], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: stateDir,
      CLOUD_ACP_CLAUDE_BIN: fixture,
      CLOUD_ACP_DISABLE_RELAY: "1",
      CLOUD_ACP_POLL_MS: "60",
      CLOUD_ACP_RPC_TIMEOUT_MS: "200",
      CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
      CLOUD_ACP_FIXTURE_RPC_STATE_FILE: stateFile,
      CLOUD_ACP_FIXTURE_RPC_SPAWN_LOG: spawnLog,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  t.after(() => child.kill());

  const chunks: string[] = [];
  const connection = acp.client({ name: "cloud-acp-resilience-test" })
    .onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        chunks.push(params.update.content.text);
      }
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));

  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await connection.agent.request("session/new", { cwd: repoDir, mcpServers: [] });

  const watchPromise = connection.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "watch session_CloudResilient1" }],
  });

  // Wait for first successful poll to persist the cached transcript.
  const transcriptPath = join(stateDir, "claude", "transcripts", "session_CloudResilient1.json");
  let firstMtime = 0;
  for (let i = 0; i < 60; i += 1) {
    const info = await stat(transcriptPath).catch(() => null);
    if (info) {
      firstMtime = info.mtimeMs;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(firstMtime > 0, "expected initial transcript to be saved");

  // Wait through a couple of unchanged idle polls and verify the transcript file wasn't rewritten.
  await new Promise((r) => setTimeout(r, 220));
  const afterIdle = await stat(transcriptPath);
  assert.equal(afterIdle.mtimeMs, firstMtime, "expected idle poll to skip rewriting unchanged transcript");

  // Inject 4 consecutive mid-watch failures (more than the old limit of 3), then transition to idle.
  await writeFile(stateFile, JSON.stringify({
    session: { ...baseSession, status: "idle", worker_status: "idle", updated_at: "2026-12-26T20:05:00.000Z" },
    entries: [
      { type: "user", uuid: "u1", timestamp: "2026-12-26T20:00:00.000Z", sessionId: "vm-res-1", message: { role: "user", content: "Long task" } },
      { type: "assistant", uuid: "a1", timestamp: "2026-12-26T20:05:00.000Z", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "Recovered and finished." }] } },
    ],
    failNext: ["exit", "exit", "exit", "exit"],
  }), "utf8");

  const result = await watchPromise;
  assert.deepEqual(result, { stopReason: "end_turn" });
  const joined = chunks.join("");
  assert.match(joined, /Temporary sync issue/);
  assert.match(joined, /Recovered and finished\./);

  child.stdin.end();
  assert.deepEqual(await done, [0, null]);
});
