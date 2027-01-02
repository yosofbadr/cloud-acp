import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import { listCodexModels } from "../dist/codex-models.js";
import {
  PROVIDER_NAMES,
  applyCopilotConfigOption,
  applyCursorConfigOption,
  applyDevinConfigOption,
  applyJulesConfigOption,
  buildCopilotSessionConfig,
  buildCursorSessionConfig,
  buildDevinSessionConfig,
  buildJulesSessionConfig,
  codexModelOptions,
  extractCursorAgentId,
  getProvider,
  type ProviderName,
} from "../dist/providers/index.js";
import type { SessionRecord } from "../dist/sessions.js";
import { configureT3CodeProvider, runDoctor } from "../dist/setup.js";

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function makeTempRepo(t: TestContext, slug = "acme/app"): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "cloud-acp-multi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, slug.split("/")[1]);
  await mkdir(repo, { recursive: true });
  await execFile("git", ["init", "-q", "-b", "main", repo]);
  await execFile("git", ["-C", repo, "config", "user.email", "dev@example.com"]);
  await execFile("git", ["-C", repo, "config", "user.name", "Acme Dev"]);
  await execFile("git", ["-C", repo, "remote", "add", "origin", `https://github.com/${slug}.git`]);
  await writeFile(join(repo, "README.md"), "# Acme App\n", "utf8");
  await execFile("git", ["-C", repo, "add", "README.md"]);
  await execFile("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  return { root, repo };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startMockServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => Promise<void> | void,
): Promise<string> {
  const server = createServer(async (req, res) => {
    try {
      const body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
        ? await readJsonBody(req)
        : {};
      await handler(req, res, body);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function connectProvider(
  t: TestContext,
  provider: ProviderName,
  cwd: string,
  env: NodeJS.ProcessEnv = {},
  answerPermission?: (req: acp.RequestPermissionRequest) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>,
) {
  const child = spawn(process.execPath, [cli, provider], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: join(cwd, "..", `state-${provider}`),
      CLOUD_ACP_POLL_MS: "30",
      ...env,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  const text: string[] = [];
  const updates: acp.SessionUpdate[] = [];
  const app = acp.client({ name: "cloud-acp-multi-test" });
  if (answerPermission) {
    app.onRequest("session/request_permission", ({ params }) => answerPermission(params));
  }
  const connection = app
    .onNotification("session/update", ({ params }) => {
      updates.push(params.update);
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        text.push(params.update.content.text);
      }
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
  t.after(() => child.kill());
  const init = await connection.agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { auth: { terminal: true } },
  });
  return {
    init,
    text,
    updates,
    agent: connection.agent,
    newSession: () => connection.agent.request("session/new", { cwd, mcpServers: [] }),
    prompt: (sessionId: string, promptText: string) =>
      connection.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: promptText }],
      }),
    close: async () => {
      child.stdin.end();
      assert.deepEqual(await done, [0, null]);
    },
  };
}

test("provider registry exposes all 6 cloud providers and config helpers validate inputs", () => {
  assert.deepEqual(PROVIDER_NAMES, ["claude", "codex", "cursor", "jules", "copilot", "devin"]);
  assert.ok(codexModelOptions({}).some((m) => m.id === "default"));
  assert.equal(codexModelOptions({}).length, 1);

  assert.equal(extractCursorAgentId("bc_abc12345"), "bc_abc12345");
  assert.equal(extractCursorAgentId("https://cursor.com/agents?selectedBcId=bc-1234-5678"), "bc-1234-5678");

  const cursorSession: Partial<SessionRecord> = {};
  assert.equal(buildCursorSessionConfig(cursorSession, {}).configOptions.length, 2);
  applyCursorConfigOption(cursorSession, "model", "composer-2", {});
  applyCursorConfigOption(cursorSession, "auto_create_pr", "false", {});
  assert.equal(cursorSession.selectedModel, "composer-2");
  assert.equal(cursorSession.providerOptions?.autoCreatePr, "false");

  const julesSession: Partial<SessionRecord> = {};
  assert.equal(buildJulesSessionConfig(julesSession, {}).configOptions.length, 2);
  applyJulesConfigOption(julesSession, "automation_mode", "AUTOMATION_MODE_UNSPECIFIED", {});
  applyJulesConfigOption(julesSession, "plan_approval", "require", {});
  assert.equal(julesSession.providerOptions?.planApproval, "require");

  const copilotSession: Partial<SessionRecord> = {};
  const copilotEnv = { CLOUD_ACP_COPILOT_AGENTS: "security=Security Reviewer" };
  assert.equal(buildCopilotSessionConfig(copilotSession, copilotEnv).configOptions.length, 2);
  applyCopilotConfigOption(copilotSession, "custom_agent", "security", copilotEnv);
  assert.equal(copilotSession.providerOptions?.customAgent, "security");

  const devinSession: Partial<SessionRecord> = {};
  const devinEnv = { CLOUD_ACP_DEVIN_PLAYBOOKS: "pb_1=Bug Fix" };
  assert.equal(buildDevinSessionConfig(devinSession, devinEnv).configOptions.length, 2);
  applyDevinConfigOption(devinSession, "max_acu_limit", "10", devinEnv);
  applyDevinConfigOption(devinSession, "playbook", "pb_1", devinEnv);
  assert.equal(devinSession.providerOptions?.maxAcuLimit, "10");
  assert.equal(devinSession.providerOptions?.playbookId, "pb_1");
});

const codexFixture = fileURLToPath(new URL("./provider-fixture.js", import.meta.url));

function values(options: acp.SessionConfigOption[] | null | undefined, id: string) {
  const option = options?.find((item) => item.id === id);
  assert.ok(option?.type === "select");
  return { current: option.currentValue, all: option.options.map((item) => ("value" in item ? item.value : item.group)) };
}

test("Codex picker offers the models and effort levels Codex reports", async (t) => {
  const { repo } = await makeTempRepo(t);
  const env = { CLOUD_ACP_CODEX_BIN: codexFixture, CLOUD_ACP_FIXTURE_ECHO_CODEX_ARGS: "1" };

  const client = await connectProvider(t, "codex", repo, env);
  const { sessionId, configOptions } = await client.newSession();
  assert.deepEqual(values(configOptions, "model"), { current: "default", all: ["default", "gpt-next", "gpt-small"] });
  assert.deepEqual(values(configOptions, "thought_level").all, ["default", "low", "xhigh", "ultra", "max"]);
  const set = async (configId: string, value: string) =>
    (await client.agent.request("session/set_config_option", { sessionId, configId, value })).configOptions;
  assert.deepEqual(values(await set("model", "gpt-next"), "thought_level").all, ["default", "low", "xhigh", "ultra"]);
  await assert.rejects(set("thought_level", "max"));
  assert.equal(values(await set("thought_level", "ultra"), "thought_level").current, "ultra");
  await client.prompt(sessionId, "Check tests");
  assert.match(client.text.join(""), /"--model","gpt-next","--effort","ultra"/);

  // Codex fixes the model when the session starts, but still takes an effort for each follow-up.
  client.text.length = 0;
  await set("model", "gpt-next");
  await client.prompt(sessionId, "Follow up");
  assert.match(client.text.join(""), /"--json","--effort","ultra","resume"/);
  await assert.rejects(set("model", "gpt-small"), /Start a new session/);

  // A level the new model lacks must not be sent with it.
  const { sessionId: unsent } = await client.newSession();
  for (const [configId, value] of [["model", "gpt-next"], ["thought_level", "ultra"]]) {
    await client.agent.request("session/set_config_option", { sessionId: unsent, configId, value });
  }
  const switched = await client.agent.request("session/set_config_option", { sessionId: unsent, configId: "model", value: "gpt-small" });
  assert.deepEqual(values(switched.configOptions, "thought_level"), { current: "default", all: ["default", "low", "max"] });
  await client.close();

  const preset = await connectProvider(t, "codex", repo, { ...env, CLOUD_ACP_CODEX_MODEL: "gpt-small" });
  assert.deepEqual(values((await preset.newSession()).configOptions, "model"), { current: "gpt-small", all: ["default", "gpt-next", "gpt-small"] });
  await preset.close();

  const custom = await connectProvider(t, "codex", repo, { ...env, CLOUD_ACP_CODEX_MODELS: "gpt-pinned=Pinned" });
  assert.deepEqual(values((await custom.newSession()).configOptions, "model").all, ["default", "gpt-pinned"]);
  await custom.close();

  const older = await connectProvider(t, "codex", repo, { ...env, CLOUD_ACP_FIXTURE_CODEX_MODELS: "unsupported" });
  const fallback = (await older.newSession()).configOptions;
  assert.deepEqual(values(fallback, "model").all, ["default"]);
  assert.deepEqual(values(fallback, "thought_level").all, ["default", "low", "medium", "high", "xhigh"]);
  await older.close();
});

test("a hung Codex model listing times out, is cached briefly, and is force-killed", { timeout: 20_000 }, async (t) => {
  const { root } = await makeTempRepo(t);
  const log = join(root, "app-server.log");
  const env = {
    ...process.env,
    CODEX_HOME: root,
    CLOUD_ACP_CODEX_BIN: codexFixture,
    CLOUD_ACP_FIXTURE_CODEX_MODELS: "hang",
    CLOUD_ACP_FIXTURE_CODEX_LOG: log,
  };
  const pids = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  const until = async (done: () => Promise<boolean> | boolean) => {
    while (!(await done())) await new Promise((resolve) => setImmediate(resolve));
  };
  const running = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  t.after(async () => (await pids()).filter(running).forEach((pid) => process.kill(pid, "SIGKILL")));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

  const listing = listCodexModels(env);
  await until(async () => (await pids()).length === 1);
  const [pid] = await pids();
  t.mock.timers.tick(5_000);
  assert.deepEqual(await listing, []);
  assert.deepEqual(await listCodexModels(env), []);
  assert.deepEqual(await pids(), [pid]);

  assert.ok(running(pid));
  t.mock.timers.tick(5_000);
  await until(() => !running(pid));

  t.mock.timers.tick(60_000);
  const retried = await listCodexModels({ ...env, CLOUD_ACP_FIXTURE_CODEX_MODELS: "" });
  assert.deepEqual(retried.map((model) => model.id), ["gpt-next", "gpt-small"]);
});

test("a failed Codex model refresh keeps the last list and the saved effort", async (t) => {
  const { root } = await makeTempRepo(t);
  const codex = getProvider("codex");
  const env = { ...process.env, CODEX_HOME: root, CLOUD_ACP_CODEX_BIN: codexFixture };
  const failing = { ...env, CLOUD_ACP_FIXTURE_CODEX_MODELS: "error" };
  const session: Partial<SessionRecord> = { selectedModel: "gpt-next", selectedEffort: "ultra" };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  const listed = await codex.buildSessionConfig(session, env);
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await codex.buildSessionConfig(session, failing), listed);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await codex.applyConfigOption(session, "model", "gpt-next", failing), listed);
  assert.equal(session.selectedEffort, "ultra");

  // With no list at all, the saved effort stays selected until the model changes.
  const unlisted = { ...failing, CODEX_HOME: join(root, "unlisted") };
  const { configOptions } = await codex.applyConfigOption(session, "model", "gpt-next", unlisted);
  assert.deepEqual(values(configOptions, "model"), { current: "gpt-next", all: ["default", "gpt-next"] });
  assert.deepEqual(values(configOptions, "thought_level"), { current: "ultra", all: ["default", "low", "medium", "high", "xhigh", "ultra"] });
  await codex.applyConfigOption(session, "thought_level", "ultra", unlisted);
  assert.equal(session.selectedEffort, "ultra");
  await codex.applyConfigOption(session, "model", "gpt-small", unlisted);
  assert.equal(session.selectedEffort, undefined);
});

test("Codex keeps the launch model and drops an unsupported CLOUD_ACP_CODEX_EFFORT", async (t) => {
  const { repo } = await makeTempRepo(t);
  const env = { CLOUD_ACP_CODEX_BIN: codexFixture, CLOUD_ACP_FIXTURE_ECHO_CODEX_ARGS: "1", CLOUD_ACP_CODEX_EFFORT: "max" };

  const first = await connectProvider(t, "codex", repo, { ...env, CLOUD_ACP_CODEX_MODEL: "gpt-small" });
  const { sessionId } = await first.newSession();
  await first.prompt(sessionId, "Start");
  assert.match(first.text.join(""), /"--model","gpt-small","--effort","max"/);
  await first.close();

  const next = await connectProvider(t, "codex", repo, { ...env, CLOUD_ACP_CODEX_MODEL: "gpt-next" });
  const { configOptions } = await next.agent.request("session/resume", { sessionId, cwd: repo, mcpServers: [] });
  assert.equal(values(configOptions, "model").current, "gpt-small");
  const set = (value: string) => next.agent.request("session/set_config_option", { sessionId, configId: "model", value });
  await set("gpt-small");
  await assert.rejects(set("gpt-next"), /Start a new session/);

  const { sessionId: unsupported, configOptions: fresh } = await next.newSession();
  assert.equal(values(fresh, "thought_level").current, "default");
  await next.prompt(unsupported, "Start");
  assert.match(next.text.join(""), /"--model","gpt-next"/);
  assert.doesNotMatch(next.text.join(""), /--effort/);
  await next.close();
});

test("Codex Cloud streams reasoning, command_execution, file_change, mcp_tool_call, and replays transcript on session/load", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempRepo(t);
  const fakeCodex = join(root, "fake-codex");
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
let input = "";
for await (const chunk of process.stdin) input += chunk;
const send = (obj) => console.log(JSON.stringify(obj));
send({ type: "thread.started", thread_id: "11111111-2222-4333-8444-555555555555" });
send({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Checking repository test setup." } });
send({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "npm test" } });
send({ type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "npm test", aggregated_output: "50 passed", exit_code: 0, status: "completed" } });
send({ type: "item.completed", item: { id: "fc1", type: "file_change", changes: [{ path: "src/index.ts", kind: "update" }], status: "completed" } });
send({ type: "item.completed", item: { id: "mcp1", type: "mcp_tool_call", server: "docs", tool: "search", arguments: { q: "acp" }, result: { hits: 2 }, status: "completed" } });
send({ type: "item.completed", item: { id: "msg1", type: "agent_message", text: "Done handling: " + input } });
send({ type: "turn.completed", usage: {} });
`,
  );
  await chmod(fakeCodex, 0o755);

  const client = await connectProvider(t, "codex", repo, { CLOUD_ACP_CODEX_BIN: fakeCodex });
  assert.equal(client.init.agentInfo?.title, "Codex Cloud");
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "Run tests");

  assert.ok(client.updates.some((u) => u.sessionUpdate === "agent_thought_chunk"));
  assert.ok(client.updates.some((u) => u.sessionUpdate === "tool_call" && u.name === "Bash"));
  assert.ok(client.updates.some((u) => u.sessionUpdate === "tool_call" && u.name === "Edit"));
  assert.ok(client.updates.some((u) => u.sessionUpdate === "tool_call" && u.name === "mcp__docs__search"));
  assert.ok(client.updates.some((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "cmd1" && u.status === "completed"));
  assert.match(client.text.join(""), /Done handling: Run tests/);

  client.updates.length = 0;
  await client.agent.request("session/load", { sessionId, cwd: repo, mcpServers: [] });
  assert.ok(client.updates.some((u) => u.sessionUpdate === "user_message_chunk" && u.content.type === "text" && u.content.text === "Run tests"));
  assert.ok(client.updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("Done handling: Run tests")));
  await client.close();
});

test("Cursor Cloud Agents v0 & v1 launch, poll conversation, follow up, stop, load, and list --cloud", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempRepo(t, "acme/app");
  let polls = 0;
  let stopped = false;
  let v0CreatedPayload: Record<string, unknown> | null = null;
  let v1CreatedPayload: Record<string, unknown> | null = null;
  let followups = 0;

  const baseUrl = await startMockServer(t, (req, res, body) => {
    const auth = req.headers.authorization;
    assert.equal(auth, `Basic ${Buffer.from("crsr_test_key:").toString("base64")}`);
    const url = req.url || "";

    if (req.method === "POST" && url === "/v0/agents") {
      v0CreatedPayload = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "bc_test1234",
        name: "Add health endpoint",
        status: "CREATING",
        source: { repository: "https://github.com/acme/app", ref: "main" },
        target: { branchName: "cursor/health-1", url: "https://cursor.com/agents?selectedBcId=bc_test1234" },
      }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/v0/agents?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        agents: [{
          id: "bc_test1234",
          name: "Add health endpoint",
          status: "FINISHED",
          source: { repository: "https://github.com/acme/app", ref: "main" },
          target: { branchName: "cursor/health-1", prUrl: "https://github.com/acme/app/pull/42" },
        }],
      }));
      return;
    }
    if (req.method === "GET" && url === "/v0/agents/bc_test1234") {
      polls += 1;
      const done = polls >= 2;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "bc_test1234",
        name: "Add health endpoint",
        status: done ? "FINISHED" : "RUNNING",
        model: "composer-2",
        source: { repository: "https://github.com/acme/app", ref: "main" },
        target: {
          branchName: "cursor/health-1",
          prUrl: done ? "https://github.com/acme/app/pull/42" : null,
          url: "https://cursor.com/agents?selectedBcId=bc_test1234",
        },
      }));
      return;
    }
    if (req.method === "GET" && url === "/v0/agents/bc_test1234/conversation") {
      const messages = [
        // Deliberately rotate IDs on each poll to verify stable content deduplication.
        { id: `ephemeral_u_${polls}`, type: "user_message", text: "Add /health endpoint" },
        { id: `ephemeral_a_${polls}`, type: "assistant_message", text: "Implemented /health and tests." },
      ];
      if (followups > 0) {
        messages.push({ id: `ephemeral_u2_${polls}`, type: "user_message", text: "Add docs too" });
        messages.push({ id: `ephemeral_a2_${polls}`, type: "assistant_message", text: "Added docs for /health." });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "bc_test1234", messages }));
      return;
    }
    if (req.method === "POST" && url === "/v0/agents/bc_test1234/followup") {
      followups += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && url === "/v0/agents/bc_test1234/stop") {
      stopped = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && url === "/v1/agents") {
      v1CreatedPayload = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "bc-v1-run-001",
        status: "RUNNING",
        latestRunId: "run_1",
      }));
      return;
    }
    if (req.method === "GET" && url === "/v1/agents/bc-v1-run-001") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "bc-v1-run-001",
        status: "FINISHED",
        latestRunId: "run_1",
        target: { branchName: "cursor/v1-fix", prUrl: "https://github.com/acme/app/pull/99" },
      }));
      return;
    }
    if (req.method === "GET" && url === "/v1/agents/bc-v1-run-001/runs/run_1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "run_1",
        status: "FINISHED",
        messages: [{ role: "assistant", text: "Completed via v1 runs API." }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const env = {
    CLOUD_ACP_STATE_DIR: join(root, "state"),
    CURSOR_AGENTS_API_KEY: "crsr_test_key",
    CLOUD_ACP_CURSOR_API_URL: baseUrl,
  };

  const client = await connectProvider(t, "cursor", repo, env);
  assert.equal(client.init.agentInfo?.title, "Cursor Cloud");
  const { sessionId } = await client.newSession();
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "composer-2" });
  await client.prompt(sessionId, "Add /health endpoint");

  assert.equal((v0CreatedPayload as { model?: string } | null)?.model, "composer-2");
  const output = client.text.join("");
  assert.match(output, /Implemented \/health and tests\./);
  assert.equal(output.match(/Implemented \/health and tests\./g)?.length, 1);
  assert.match(output, /https:\/\/github\.com\/acme\/app\/pull\/42/);

  client.text.length = 0;
  await client.prompt(sessionId, "Add docs too");
  assert.match(client.text.join(""), /Added docs for \/health\./);

  client.text.length = 0;
  await client.prompt(sessionId, "/stop");
  assert.equal(stopped, true);
  assert.match(client.text.join(""), /Requested stop/);

  const listed = await execFile(process.execPath, [cli, "list", "--provider", "cursor", "--cloud", "--json"], {
    env: { ...process.env, ...env },
  });
  const parsedList = JSON.parse(listed.stdout) as { sessions: Array<{ remoteId: string; prUrl: string }> };
  assert.equal(parsedList.sessions[0].remoteId, "bc_test1234");
  assert.equal(parsedList.sessions[0].prUrl, "https://github.com/acme/app/pull/42");
  await client.close();

  // Verify v1 API path too.
  const v1Client = await connectProvider(t, "cursor", repo, {
    ...env,
    CLOUD_ACP_STATE_DIR: join(root, "state-v1"),
    CLOUD_ACP_CURSOR_API_VERSION: "v1",
  });
  const v1Session = await v1Client.newSession();
  await v1Client.agent.request("session/set_config_option", { sessionId: v1Session.sessionId, configId: "model", value: "composer-2" });
  await v1Client.prompt(v1Session.sessionId, "Fix CI");
  assert.deepEqual((v1CreatedPayload as { model?: unknown } | null)?.model, { id: "composer-2" });
  assert.match(v1Client.text.join(""), /Completed via v1 runs API\./);
  assert.match(v1Client.text.join(""), /https:\/\/github\.com\/acme\/app\/pull\/99/);
  await v1Client.close();
});

test("Google Jules REST API streams plan, bash artifacts, native ACP plan approval, follow-up, and CLI fallback", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempRepo(t, "acme/app");
  let approved = false;
  let followups = 0;
  let createBody: Record<string, unknown> | null = null;

  const baseUrl = await startMockServer(t, (req, res, body) => {
    assert.equal(req.headers["x-goog-api-key"], "jules_test_key");
    const url = req.url || "";

    if (req.method === "POST" && url === "/sessions") {
      createBody = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        name: "sessions/jules_101",
        id: "jules_101",
        title: "Add caching",
        state: "AWAITING_PLAN_APPROVAL",
        url: "https://jules.google.com/session/jules_101",
      }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/sessions?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        sessions: [{
          name: "sessions/jules_101",
          id: "jules_101",
          title: "Add caching",
          state: "COMPLETED",
          sourceContext: { source: "sources/github/acme/app", githubRepoContext: { startingBranch: "main" } },
          outputs: [{ pullRequest: { url: "https://github.com/acme/app/pull/77" } }],
        }],
      }));
      return;
    }
    if (req.method === "GET" && url === "/sessions/jules_101") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        name: "sessions/jules_101",
        id: "jules_101",
        title: "Add caching",
        state: approved ? "COMPLETED" : "AWAITING_PLAN_APPROVAL",
        sourceContext: { source: "sources/github/acme/app", githubRepoContext: { startingBranch: "main" } },
        outputs: approved ? [{ pullRequest: { url: "https://github.com/acme/app/pull/77" } }] : [],
      }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/sessions/jules_101/activities")) {
      const activities: unknown[] = [
        {
          id: "act1",
          planGenerated: {
            plan: {
              id: "p1",
              steps: [{ index: 0, title: "Add cache", description: "Cache responses in memory" }],
            },
          },
        },
      ];
      if (approved) {
        activities.push({
          id: "act2",
          progressUpdated: { title: "Running suite", description: "npm test" },
          artifacts: [{ bashOutput: { command: "npm test", output: "ok", exitCode: 0 } }],
        });
        activities.push({
          id: "act3",
          agentMessaged: { message: "Caching implemented and verified." },
        });
      }
      if (followups > 0) {
        activities.push({
          id: "act4",
          agentMessaged: { message: "Added TTL option as requested." },
        });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ activities }));
      return;
    }
    if (req.method === "POST" && url === "/sessions/jules_101:approvePlan") {
      approved = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "POST" && url === "/sessions/jules_101:sendMessage") {
      followups += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const permissions: acp.RequestPermissionRequest[] = [];
  const env = {
    CLOUD_ACP_STATE_DIR: join(root, "state-jules"),
    JULES_API_KEY: "jules_test_key",
    CLOUD_ACP_JULES_API_URL: baseUrl,
  };
  const client = await connectProvider(t, "jules", repo, env, (req) => {
    permissions.push(req);
    return { outcome: { outcome: "selected", optionId: "approve_plan" } };
  });
  assert.equal(client.init.agentInfo?.title, "Google Jules");
  const { sessionId } = await client.newSession();
  await client.agent.request("session/set_config_option", { sessionId, configId: "plan_approval", value: "require" });
  await client.prompt(sessionId, "Add caching");

  assert.equal((createBody as { requirePlanApproval?: boolean } | null)?.requirePlanApproval, true);
  assert.equal(permissions.length, 1);
  assert.equal(approved, true);
  assert.ok(client.updates.some((u) => u.sessionUpdate === "tool_call" && u.name === "Bash"));
  assert.match(client.text.join(""), /Add cache/);
  assert.match(client.text.join(""), /Caching implemented and verified\./);
  assert.match(client.text.join(""), /https:\/\/github\.com\/acme\/app\/pull\/77/);

  client.text.length = 0;
  await client.prompt(sessionId, "Add TTL option");
  assert.match(client.text.join(""), /Added TTL option as requested\./);

  const listed = await execFile(process.execPath, [cli, "list", "--provider", "jules", "--cloud", "--json"], {
    env: { ...process.env, ...env },
  });
  assert.equal(JSON.parse(listed.stdout).sessions[0].remoteId, "jules_101");
  await client.close();

  // CLI fallback without JULES_API_KEY
  const fakeJules = join(root, "fake-jules");
  await writeFile(
    fakeJules,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "remote" && args[1] === "new") {
  console.log("Created session https://jules.google.com/session/cli_session_9");
} else if (args[0] === "remote" && args[1] === "pull") {
  console.log("Applied patch for " + args[args.indexOf("--session") + 1]);
} else if (args[0] === "remote" && args[1] === "list") {
  console.log("ID\\tTITLE\\tSTATUS\\ncli_session_9\\tCLI task\\trunning");
} else if (args[0] === "login") {
  console.log("fixture jules login ok");
}
`,
  );
  await chmod(fakeJules, 0o755);

  const cliClient = await connectProvider(t, "jules", repo, {
    CLOUD_ACP_STATE_DIR: join(root, "state-jules-cli"),
    JULES_API_KEY: "",
    CLOUD_ACP_JULES_API_KEY: "",
    CLOUD_ACP_JULES_BIN: fakeJules,
  });
  const cliSession = await cliClient.newSession();
  await cliClient.prompt(cliSession.sessionId, "Refactor helper");
  assert.match(cliClient.text.join(""), /https:\/\/jules\.google\.com\/session\/cli_session_9/);
  cliClient.text.length = 0;
  await cliClient.prompt(cliSession.sessionId, "/pull --apply");
  assert.match(cliClient.text.join(""), /Applied patch for cli_session_9/);
  await cliClient.close();
});

test("GitHub Copilot Cloud creates, watches, follows up via gh agent-task & gh pr comment, and lists tasks", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempRepo(t, "acme/app");
  const counterFile = join(root, "copilot-polls.txt");
  const commentFile = join(root, "copilot-comment.txt");
  const fakeGh = join(root, "fake-gh");
  await writeFile(
    fakeGh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "agent-task" && args[1] === "create") {
  let prompt = "";
  process.stdin.on("data", (c) => { prompt += c; });
  process.stdin.on("end", () => {
    console.log("Created https://github.com/acme/app/pull/55/agent-sessions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  });
} else if (args[0] === "agent-task" && args[1] === "view") {
  const count = Number(fs.existsSync(${JSON.stringify(counterFile)}) ? fs.readFileSync(${JSON.stringify(counterFile)}, "utf8") : "0") + 1;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(count));
  if (args.includes("--log")) {
    console.log(count >= 2 ? "Step 1: cloned\\nStep 2: tests passed" : "Step 1: cloned");
  } else {
    console.log(JSON.stringify({
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      name: "Fix lint errors",
      state: count >= 3 ? "completed" : "in_progress",
      repository: "acme/app",
      pullRequestNumber: 55,
      pullRequestTitle: "Fix lint errors",
      pullRequestUrl: "https://github.com/acme/app/pull/55",
      updatedAt: "2026-12-27T00:00:00Z",
    }));
  }
} else if (args[0] === "agent-task" && args[1] === "list") {
  console.log(JSON.stringify([{
    id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    name: "Fix lint errors",
    state: "completed",
    repository: "acme/app",
    pullRequestNumber: 55,
    pullRequestTitle: "Fix lint errors",
    pullRequestUrl: "https://github.com/acme/app/pull/55",
    updatedAt: "2026-12-27T00:00:00Z",
  }]));
} else if (args[0] === "pr" && args[1] === "comment") {
  fs.writeFileSync(${JSON.stringify(commentFile)}, JSON.stringify(args));
  console.log("https://github.com/acme/app/pull/55#issuecomment-1");
} else if (args[0] === "auth" && args[1] === "login") {
  console.log("fixture gh auth login ok");
}
`,
  );
  await chmod(fakeGh, 0o755);

  const env = {
    CLOUD_ACP_STATE_DIR: join(root, "state-copilot"),
    CLOUD_ACP_GH_BIN: fakeGh,
  };
  const client = await connectProvider(t, "copilot", repo, env);
  assert.equal(client.init.agentInfo?.title, "GitHub Copilot Cloud");
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "Fix lint errors");

  const out = client.text.join("");
  assert.match(out, /Step 1: cloned/);
  assert.match(out, /Step 2: tests passed/);
  assert.match(out, /https:\/\/github\.com\/acme\/app\/pull\/55/);

  client.text.length = 0;
  await client.prompt(sessionId, "Also format docs");
  assert.match(client.text.join(""), /Posted follow-up comment to @copilot on PR #55/);
  const recordedComment = JSON.parse(await readFile(commentFile, "utf8")) as string[];
  assert.ok(recordedComment.includes("@copilot Also format docs"));

  const listed = await execFile(process.execPath, [cli, "list", "--provider", "copilot", "--cloud", "--json"], {
    env: { ...process.env, ...env },
  });
  assert.equal(JSON.parse(listed.stdout).sessions[0].remoteId, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  await client.close();
});

test("Devin Cloud launches, handles blocked state, resumes via message, finishes with PR, and lists sessions", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempRepo(t, "acme/app");
  let resumed = false;
  let createdBody: Record<string, unknown> | null = null;

  const baseUrl = await startMockServer(t, (req, res, body) => {
    assert.equal(req.headers.authorization, "Bearer devin_test_key");
    const url = req.url || "";

    if (req.method === "POST" && url === "/sessions") {
      createdBody = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        session_id: "devin-abc123",
        url: "https://app.devin.ai/sessions/devin-abc123",
      }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/sessions?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        sessions: [{
          session_id: "devin-abc123",
          title: "Upgrade deps",
          status_enum: "finished",
          url: "https://app.devin.ai/sessions/devin-abc123",
          pull_request: { url: "https://github.com/acme/app/pull/88" },
        }],
      }));
      return;
    }
    if (req.method === "GET" && url === "/sessions/devin-abc123") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        session_id: "devin-abc123",
        title: "Upgrade deps",
        status_enum: resumed ? "finished" : "blocked",
        url: "https://app.devin.ai/sessions/devin-abc123",
        pull_request: resumed ? { url: "https://github.com/acme/app/pull/88" } : null,
        messages: resumed
          ? [
              { type: "devin_message", message: "Should I bump minor versions too?" },
              { type: "user_message", message: "Yes, bump minor versions." },
              { type: "devin_message", message: "Bumped minor versions and opened PR." },
            ]
          : [{ type: "devin_message", message: "Should I bump minor versions too?" }],
      }));
      return;
    }
    if (req.method === "POST" && url === "/sessions/devin-abc123/message") {
      resumed = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const env = {
    CLOUD_ACP_STATE_DIR: join(root, "state-devin"),
    DEVIN_API_KEY: "devin_test_key",
    CLOUD_ACP_DEVIN_API_URL: baseUrl,
  };
  const client = await connectProvider(t, "devin", repo, env);
  assert.equal(client.init.agentInfo?.title, "Devin Cloud");
  const { sessionId } = await client.newSession();
  await client.agent.request("session/set_config_option", { sessionId, configId: "max_acu_limit", value: "10" });
  await client.prompt(sessionId, "Upgrade deps");

  assert.equal((createdBody as { max_acu_limit?: number } | null)?.max_acu_limit, 10);
  assert.match(client.text.join(""), /Should I bump minor versions too\?/);
  assert.match(client.text.join(""), /waiting for your reply/);

  client.text.length = 0;
  await client.prompt(sessionId, "Yes, bump minor versions.");
  assert.match(client.text.join(""), /Bumped minor versions and opened PR\./);
  assert.match(client.text.join(""), /https:\/\/github\.com\/acme\/app\/pull\/88/);

  const listed = await execFile(process.execPath, [cli, "list", "--provider", "devin", "--cloud", "--json"], {
    env: { ...process.env, ...env },
  });
  assert.equal(JSON.parse(listed.stdout).sessions[0].remoteId, "devin-abc123");
  await client.close();
});

test("configureT3CodeProvider only registers configured/requested providers and doctor reports provider statuses", async (t) => {
  const { root, repo } = await makeTempRepo(t);
  const t3Home = join(root, "t3");
  const settingsPath = join(t3Home, "userdata", "settings.json");
  await mkdir(join(t3Home, "userdata"), { recursive: true });
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {} }, null, 2));

  // Without API keys, only Claude Cloud should be registered — no unconfigured clutter.
  const minimalEnv: NodeJS.ProcessEnv = {
    HOME: root,
    XDG_STATE_HOME: join(root, "xdg-state"),
    PATH: process.env.PATH,
  };
  const first = await configureT3CodeProvider({
    t3Home,
    claudeBin: "/usr/bin/claude",
    env: minimalEnv,
  });
  assert.equal(first.configured, true);
  assert.deepEqual(Object.keys(first.registeredProviders || {}), ["claude"]);

  // Requesting an unconfigured API provider skips it instead of cluttering settings.json.
  const skipped = await configureT3CodeProvider({
    t3Home,
    claudeBin: "/usr/bin/claude",
    includeProviders: ["claude", "cursor", "devin"],
    env: minimalEnv,
  });
  assert.deepEqual(Object.keys(skipped.registeredProviders || {}), ["claude"]);
  assert.deepEqual(skipped.skippedProviders?.map((s) => s.provider), ["cursor", "devin"]);

  // With Cursor & Jules API keys present, they register cleanly with sensitive env entries.
  const configured = await configureT3CodeProvider({
    t3Home,
    claudeBin: "/usr/bin/claude",
    env: {
      PATH: process.env.PATH,
      CURSOR_AGENTS_API_KEY: "crsr_example",
      JULES_API_KEY: "jules_example",
    },
  });
  assert.deepEqual(Object.keys(configured.registeredProviders || {}).sort(), ["claude", "cursor", "jules"]);
  const saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
    providerInstances: Record<string, { config?: { commandArgs?: string[] }; environment?: Array<{ name: string; sensitive?: boolean }> }>;
  };
  assert.equal(saved.providerInstances.acpRegistry_cursor_cloud?.config?.commandArgs?.[1], "cursor");
  assert.equal(saved.providerInstances.acpRegistry_cursor_cloud?.environment?.[0]?.sensitive, true);
  assert.equal(saved.providerInstances.acpRegistry_jules_cloud?.config?.commandArgs?.[1], "jules");
  assert.equal(saved.providerInstances.acpRegistry_devin_cloud, undefined);

  const report = await runDoctor({
    cwd: repo,
    stateRoot: join(root, "state"),
    t3Home,
    env: {
      HOME: root,
      XDG_STATE_HOME: join(root, "xdg-state"),
      PATH: process.env.PATH,
      CURSOR_AGENTS_API_KEY: "crsr_example",
    },
  });
  assert.equal(report.providers.length, 6);
  const cursorStatus = report.providers.find((p) => p.provider === "cursor");
  const devinStatus = report.providers.find((p) => p.provider === "devin");
  assert.equal(cursorStatus?.configured, true);
  assert.equal(devinStatus?.configured, false);
});
