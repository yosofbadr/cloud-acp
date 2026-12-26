import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./provider-fixture.js", import.meta.url));

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cloud-acp-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function connect(t: TestContext, provider: "codex" | "claude", cwd: string) {
  const child = spawn(process.execPath, [cli, provider], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: join(cwd, "state"),
      CLOUD_ACP_CODEX_BIN: fixture,
      CLOUD_ACP_CODEX_ENV: "env_fixture",
      CLOUD_ACP_CLAUDE_BIN: fixture,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  const text: string[] = [];
  const onChunk = new Set<(chunk: string) => void>();
  const connection = acp.client({ name: "cloud-acp-test" })
    .onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        text.push(params.update.content.text);
        for (const listener of onChunk) listener(params.update.content.text);
      }
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
  t.after(() => child.kill());
  const result = await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.agentCapabilities?.sessionCapabilities, { list: {}, resume: {} });

  return {
    text,
    onChunk,
    agent: connection.agent,
    newSession: () => connection.agent.request("session/new", { cwd, mcpServers: [] }),
    prompt: (sessionId: string, promptText: string) => connection.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: promptText }],
    }),
    cancel: (sessionId: string) => connection.agent.notify("session/cancel", { sessionId }),
    close: async () => {
      child.stdin.end();
      assert.deepEqual(await done, [0, null]);
    },
  };
}

test("Codex keeps the cloud thread across an adapter restart", { timeout: 10_000 }, async (t) => {
  const cwd = await workspace(t);
  const first = await connect(t, "codex", cwd);
  const { sessionId } = await first.newSession();
  assert.deepEqual(await first.prompt(sessionId, "First prompt\nsecond line"), { stopReason: "end_turn" });
  assert.deepEqual(first.text, ["Started: First prompt\nsecond line"]);
  await first.close();

  const next = await connect(t, "codex", cwd);
  const list = await next.agent.request("session/list", { cwd });
  assert.deepEqual(list.sessions.map((item) => item.sessionId), [sessionId]);
  await next.agent.request("session/resume", { sessionId, cwd, mcpServers: [] });
  await next.prompt(sessionId, "--literal follow-up");
  assert.deepEqual(next.text, ["Resumed: --literal follow-up"]);
  await next.close();
});

test("a Codex failure preserves the native ID for the next prompt", { timeout: 10_000 }, async (t) => {
  const client = await connect(t, "codex", await workspace(t));
  const { sessionId } = await client.newSession();
  await assert.rejects(client.prompt(sessionId, "Fail after creating a thread"), /Test provider failure/);
  await client.prompt(sessionId, "Try again");
  assert.deepEqual(client.text, ["Started: Fail after creating a thread", "Resumed: Try again"]);
  await client.close();
});

test("an active Codex prompt rejects overlap and can be cancelled", { timeout: 10_000 }, async (t) => {
  const client = await connect(t, "codex", await workspace(t));
  const { sessionId } = await client.newSession();
  const started = new Promise<string>((resolve) => client.onChunk.add(resolve));
  const running = client.prompt(sessionId, "Wait for cancellation");
  await started;
  await assert.rejects(client.prompt(sessionId, "Overlap"), /already has a prompt/);
  await client.cancel(sessionId);
  assert.deepEqual(await running, { stopReason: "cancelled" });
  await client.close();
});

test("Claude starts in a PTY and queues a follow-up on the same session", {
  timeout: 10_000,
  skip: process.platform !== "darwin",
}, async (t) => {
  const client = await connect(t, "claude", await workspace(t));
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "First Claude prompt");
  await client.prompt(sessionId, "--follow-up");
  assert.deepEqual(client.text, [
    "Started a Claude Cloud session. https://claude.ai/code/session_Test123",
    "Follow-up queued in Claude Cloud. https://claude.ai/code/session_Test123",
  ]);
  await client.close();
});

test("Claude reports an untrusted workspace before creating a session", {
  timeout: 10_000,
  skip: process.platform !== "darwin",
}, async (t) => {
  const cwd = await workspace(t);
  const client = await connect(t, "claude", cwd);
  const { sessionId } = await client.newSession();
  await assert.rejects(client.prompt(sessionId, "Untrusted workspace"), /Claude Code requires workspace trust/);
  assert.deepEqual(await client.agent.request("session/list", { cwd }), { sessions: [] });
  await client.close();
});

test("initialize advertises ACP Terminal Auth when supported and --login delegates to the CLI", {
  timeout: 10_000,
}, async (t) => {
  const cwd = await workspace(t);

  for (const [provider, expectedId, expectedLoginOutput] of [
    ["claude", "claude-login", "fixture claude auth login ok"],
    ["codex", "codex-login", "fixture codex login ok"],
  ] as const) {
    const child = spawn(process.execPath, [cli, provider], {
      env: {
        ...process.env,
        CLOUD_ACP_STATE_DIR: join(cwd, `state-${provider}`),
        CLOUD_ACP_CLAUDE_BIN: fixture,
        CLOUD_ACP_CODEX_BIN: fixture,
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => child.kill());

    const initLine = new Promise<{ result?: { authMethods?: Array<{ id: string; type?: string; args?: string[]; _meta?: Record<string, unknown> }> } }>((resolve, reject) => {
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        const idx = buf.indexOf("\n");
        if (idx !== -1) resolve(JSON.parse(buf.slice(0, idx)));
      });
      child.once("error", reject);
    });

    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: { name: "ACP Registry Validator", version: "1.0.0" },
        clientCapabilities: {
          terminal: true,
          auth: { terminal: true },
          _meta: { "terminal-auth": true },
        },
      },
    }) + "\n");

    const response = await initLine;
    child.stdin.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);

    const methods = response.result?.authMethods || [];
    assert.equal(methods.length, 1);
    assert.equal(methods[0].id, expectedId);
    assert.equal(methods[0].type, "terminal");
    assert.deepEqual(methods[0].args, ["--login"]);
    assert.ok(methods[0]._meta?.["terminal-auth"]);

    const loginProc = spawn(process.execPath, [cli, provider, "--login"], {
      env: {
        ...process.env,
        CLOUD_ACP_CLAUDE_BIN: fixture,
        CLOUD_ACP_CODEX_BIN: fixture,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let loginOut = "";
    loginProc.stdout.setEncoding("utf8");
    loginProc.stdout.on("data", (chunk: string) => { loginOut += chunk; });
    assert.deepEqual(await once(loginProc, "exit"), [0, null]);
    assert.match(loginOut, new RegExp(expectedLoginOutput));
  }
});
