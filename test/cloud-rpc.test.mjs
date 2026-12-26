import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import {
  getCloudSession,
  getCloudSessionTranscript,
  listCloudSessions,
  sanitizeClaudeRpcEnv,
} from "../src/claude-cloud-client.mjs";
import { fetchClaudeTranscript, resolveRepoForSession } from "../src/claude-transcript.mjs";
import {
  applyClaudeConfigOption,
  applyCodexConfigOption,
  buildClaudeSessionConfig,
  buildCodexSessionConfig,
  checkLocalGitCloudNotice,
  sessionNameFromPrompt,
} from "../src/providers.mjs";
import { Sessions } from "../src/sessions.mjs";
import { discoverCloudSessions } from "../src/t3-sync.mjs";

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./provider-fixture.mjs", import.meta.url));

async function makeTempDir(t, prefix = "cloud-acp-rpc-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function initDemoRepo(dir, slug = "example/demo-repo") {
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

  // Fast RPC works even without a local cwd checkout!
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

  // When RPC is unavailable (default fixture exits 1), fetchClaudeTranscript falls back to --teleport cleanly.
  const configDir = join(root, "claude-config");
  const fallbackTranscript = await fetchClaudeTranscript({
    remoteId: "session_Test123",
    cwd: repoDir,
    claudeBin: fixture,
    claudeConfigDir: configDir,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
  });
  assert.equal(fallbackTranscript.source, undefined);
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

  // CLI: cloud-acp list --cloud --json
  const listOut = await execFile(process.execPath, [cli, "list", "--cloud", "--json"], { env });
  const listParsed = JSON.parse(listOut.stdout);
  assert.equal(listParsed.sessions.length, 1);
  assert.equal(listParsed.sessions[0].remoteId, "session_CloudActive1");

  // CLI: cloud-acp sync --discover --dry-run --json
  const syncOut = await execFile(process.execPath, [cli, "sync", "--discover", "--dry-run", "--json"], { env });
  const syncParsed = JSON.parse(syncOut.stdout);
  assert.equal(syncParsed.discovered, 1);
  assert.equal(syncParsed.results.some((r) => r.remoteId === "session_CloudActive1" && r.action === "would_discover"), true);

  // Programmatic discovery + ACP session/list live merge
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
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const listed = await connection.agent.request("session/list", { cwd: repoDir });
  assert.equal(listed.sessions.length, 1);
  assert.match(listed.sessions[0].title, /^\[needs approval\] Fix mobile layout/);
  child.stdin.end();
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("Claude environment option, session naming, upfront git notice, and Codex config options work", async (t) => {
  // Session name helper
  assert.equal(sessionNameFromPrompt("# Fix bug\nmore details"), "Fix bug");
  assert.ok(sessionNameFromPrompt("a".repeat(80)).endsWith("..."));

  // Claude environment config option
  const claudeEnv = { CLOUD_ACP_CLAUDE_ENVS: "ccpool_prod=Prod Runner,ccpool_dev=Dev Runner" };
  const claudeSession = {};
  const claudeCfg = buildClaudeSessionConfig(claudeSession, claudeEnv);
  const envOpt = claudeCfg.configOptions.find((opt) => opt.id === "environment");
  assert.ok(envOpt);
  assert.equal(envOpt.options.length, 3);
  const updatedClaude = applyClaudeConfigOption(claudeSession, "environment", "ccpool_prod", claudeEnv);
  assert.equal(updatedClaude.configOptions.find((opt) => opt.id === "environment").currentValue, "ccpool_prod");

  // Upfront git notice on dirty tracked file
  const root = await makeTempDir(t);
  const repoDir = join(root, "dirty-repo");
  await initDemoRepo(repoDir);
  assert.equal(await checkLocalGitCloudNotice(repoDir), null);
  await writeFile(join(repoDir, "README.md"), "# Modified locally\n", "utf8");
  const notice = await checkLocalGitCloudNotice(repoDir);
  assert.match(notice || "", /1 uncommitted tracked file/);

  // Codex config options & CLI args (--env, --model, --effort)
  const codexEnv = {
    ...process.env,
    CLOUD_ACP_STATE_DIR: join(root, "codex-state"),
    CLOUD_ACP_CODEX_BIN: fixture,
    CLOUD_ACP_CODEX_MODELS: "gpt-5.4=GPT-5.4",
    CLOUD_ACP_CODEX_ENVS: "env_prod=Production",
    CLOUD_ACP_FIXTURE_ECHO_CODEX_ARGS: "1",
  };
  const codexSession = {};
  const codexCfg = buildCodexSessionConfig(codexSession, codexEnv);
  assert.deepEqual(codexCfg.configOptions.map((o) => o.id), ["model", "thought_level", "environment"]);
  applyCodexConfigOption(codexSession, "model", "gpt-5.4", codexEnv);
  applyCodexConfigOption(codexSession, "thought_level", "xhigh", codexEnv);
  applyCodexConfigOption(codexSession, "environment", "env_prod", codexEnv);
  assert.equal(codexSession.selectedModel, "gpt-5.4");
  assert.equal(codexSession.selectedEffort, "xhigh");
  assert.equal(codexSession.selectedEnvironment, "env_prod");

  // End-to-end ACP session/set_config_option + prompt for Codex Cloud
  const child = spawn(process.execPath, [cli, "codex"], {
    env: codexEnv,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const chunks = [];
  const connection = acp.client({ name: "cloud-acp-test" })
    .onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk") chunks.push(params.update.content.text);
    })
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const created = await connection.agent.request("session/new", { cwd: repoDir, mcpServers: [] });
  assert.equal(created.configOptions.length, 3);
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
