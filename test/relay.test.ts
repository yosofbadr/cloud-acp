import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import { HOOK_SCRIPT_REL_PATH, installHooksInRepo } from "../dist/hooks.js";
import { createRelayServer } from "../dist/relay.js";

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./provider-fixture.js", import.meta.url));

async function makeTempGitRepo(t: TestContext, slug = "example/demo-app"): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "cloud-acp-relay-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, slug.split("/")[1]);
  await execFile("git", ["init", "-q", "-b", "claude/relay-demo", repo]);
  await execFile("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  await execFile("git", ["-C", repo, "config", "user.name", "Test"]);
  await execFile("git", ["-C", repo, "remote", "add", "origin", `git@github.com:${slug}.git`]);
  await writeFile(join(repo, "README.md"), "# demo\n");
  await execFile("git", ["-C", repo, "add", "README.md"]);
  await execFile("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  return { root, repo };
}

test("relay enforces hook auth, blocks proxied internal access, and falls back when no client is watching", async (t) => {
  const secret = "test-secret-token-1234";
  const relay = createRelayServer({ secret, noSubscriberGraceMs: 80, permissionTimeoutMs: 2000 });
  await new Promise<void>((r) => relay.server.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    relay.closeAll();
    relay.server.close();
  });
  const { port } = relay.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const unauth = await fetch(`${base}/hook/event`, { method: "POST", body: "{}" });
  assert.equal(unauth.status, 401);

  const proxiedInternal = await fetch(`${base}/internal/status`, {
    headers: { "x-cloud-acp-secret": secret, "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(proxiedInternal.status, 403);

  const directInternal = await fetch(`${base}/internal/status`, {
    headers: { "x-cloud-acp-secret": secret },
  });
  assert.equal(directInternal.status, 200);

  const fallbackRes = await fetch(`${base}/hook/permission`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      hookEvent: "PermissionRequest",
      repo: "example/demo-app",
      branch: "claude/nobody-watching",
      input: { session_id: "vm-none", tool_name: "Bash", tool_input: { command: "ls" } },
    }),
  });
  assert.equal(fallbackRes.status, 200);
  assert.deepEqual(await fallbackRes.json(), {});
});

test("relay bridges live PreToolUse, ACP session/request_permission (allow & deny), PostToolUse, and instant Stop wakeup", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempGitRepo(t, "example/demo-app");
  const stateDir = join(root, "state");
  const claudeConfigDir = join(root, "claude-home");
  const transcriptFile = join(root, "transcript.jsonl");
  const secret = "relay-live-secret-5678";

  await writeFile(transcriptFile, [
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "vm-uuid-1",
      gitBranch: "claude/relay-demo",
      message: { role: "user", content: "Run checked command" },
    }),
  ].join("\n") + "\n");

  const relay = createRelayServer({ secret, noSubscriberGraceMs: 2000, permissionTimeoutMs: 5000 });
  await new Promise<void>((r) => relay.server.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    relay.closeAll();
    relay.server.close();
  });
  const { port } = relay.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [cli, "claude"], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: stateDir,
      CLOUD_ACP_CLAUDE_BIN: fixture,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      CLOUD_ACP_POLL_MS: "60000",
      CLOUD_ACP_HOOK_POLL_MS: "60000",
      CLOUD_ACP_RELAY_URL: base,
      CLOUD_ACP_HOOK_SECRET: secret,
      CLOUD_ACP_FIXTURE_TRANSCRIPT_FILE: transcriptFile,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  t.after(() => child.kill());

  const updates: acp.SessionUpdate[] = [];
  const permissionRequests: acp.RequestPermissionRequest[] = [];
  const connection = acp.client({ name: "cloud-acp-relay-test" })
    .onNotification("session/update", ({ params }) => {
      updates.push(params.update);
    })
    .onRequest("session/request_permission", async ({ params }) => {
      permissionRequests.push(params);
      const rawInput = params.toolCall?.rawInput as Record<string, unknown> | undefined;
      const cmd = typeof rawInput?.command === "string" ? rawInput.command : "";
      if (cmd.includes("DENY_ME")) {
        return { outcome: { outcome: "selected", optionId: "reject_once" } };
      }
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));

  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await connection.agent.request("session/new", { cwd: repo, mcpServers: [] });

  const promptPromise = connection.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "watch https://claude.ai/code/session_RelayLive1" }],
  });

  for (let i = 0; i < 40; i += 1) {
    const status = (await (await fetch(`${base}/internal/status`, { headers: { "x-cloud-acp-secret": secret } })).json()) as {
      subscribers: number;
    };
    if (status.subscribers >= 1) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const postHook = (path: string, body: Record<string, unknown>) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ repo: "example/demo-app", branch: "claude/relay-demo", input: body }),
    });

  await postHook("/hook/event", {
    hook_event_name: "PreToolUse",
    session_id: "vm-uuid-1",
    tool_name: "Bash",
    tool_input: { command: "echo APPROVE_ME" },
    tool_use_id: "toolu_live_1",
  });

  const allowRes = await postHook("/hook/permission", {
    hook_event_name: "PermissionRequest",
    session_id: "vm-uuid-1",
    tool_name: "Bash",
    tool_input: { command: "echo APPROVE_ME" },
    tool_use_id: "toolu_live_1",
  });
  assert.deepEqual(await allowRes.json(), {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
    },
  });

  await postHook("/hook/event", {
    hook_event_name: "PostToolUse",
    session_id: "vm-uuid-1",
    tool_name: "Bash",
    tool_use_id: "toolu_live_1",
    tool_response: { stdout: "APPROVE_ME\n" },
  });

  const denyRes = await postHook("/hook/permission", {
    hook_event_name: "PermissionRequest",
    session_id: "vm-uuid-1",
    tool_name: "Bash",
    tool_input: { command: "echo DENY_ME" },
    tool_use_id: "toolu_live_2",
  });
  const denyJson = (await denyRes.json()) as { hookSpecificOutput: { decision: { behavior: string } } };
  assert.equal(denyJson.hookSpecificOutput.decision.behavior, "deny");

  await writeFile(transcriptFile, [
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "vm-uuid-1",
      gitBranch: "claude/relay-demo",
      message: { role: "user", content: "Run checked command" },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      sessionId: "vm-uuid-1",
      message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "text", text: "Completed via live hooks" }] },
    }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary" }),
  ].join("\n") + "\n");

  await postHook("/hook/event", {
    hook_event_name: "Stop",
    session_id: "vm-uuid-1",
    last_assistant_message: "Completed via live hooks",
  });

  const result = await promptPromise;
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(permissionRequests.length, 2);
  assert.ok(updates.some((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "toolu_live_1"));
  assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "toolu_live_1" && u.status === "completed"));
  assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("Completed via live hooks")));

  child.stdin.end();
  assert.deepEqual(await done, [0, null]);
});

test("installHooksInRepo writes secret-free hooks, updates .gitignore when .claude/* is ignored, and forwards in CLAUDE_CODE_REMOTE", async (t) => {
  const { repo } = await makeTempGitRepo(t, "example/demo-app");
  await writeFile(join(repo, ".gitignore"), ".claude/*\n!.claude/settings.json\n");
  await execFile("mkdir", ["-p", join(repo, ".claude")]);
  await writeFile(join(repo, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }, null, 2));

  const firstInstall = await installHooksInRepo(repo);
  assert.equal(firstInstall.gitignoreUpdated, true);
  assert.ok(firstInstall.addedRules.includes("!.claude/hooks/cloud-acp-hook.mjs"));

  const secondInstall = await installHooksInRepo(repo);
  assert.equal(secondInstall.gitignoreUpdated, false);

  const settings = JSON.parse(await readFile(join(repo, ".claude/settings.json"), "utf8")) as {
    permissions: { allow: string[] };
    hooks: Record<string, unknown[]>;
  };
  assert.deepEqual(settings.permissions, { allow: ["Read"] });
  assert.equal(settings.hooks.PermissionRequest.length, 1);
  assert.equal(settings.hooks.UserPromptSubmit.length, 1);
  assert.equal(settings.hooks.Notification.length, 1);
  assert.equal(settings.hooks.Stop.length, 1);

  const scriptPath = join(repo, HOOK_SCRIPT_REL_PATH);
  const scriptSource = await readFile(scriptPath, "utf8");
  assert.ok(scriptSource.includes("CLOUD_ACP_HOOK_SECRET"));
  assert.ok(!scriptSource.includes("https://"), "hook script must not hardcode relay URLs");

  const localRun = await execFile(process.execPath, [scriptPath, "PermissionRequest"], {
    cwd: repo,
    env: { ...process.env, CLAUDE_CODE_REMOTE: "", CLOUD_ACP_HOOK_URL: "http://127.0.0.1:1", CLOUD_ACP_HOOK_SECRET: "x" },
  });
  assert.equal(localRun.stdout, "");

  const secret = "hook-script-secret";
  const relay = createRelayServer({ secret, noSubscriberGraceMs: 2000 });
  await new Promise<void>((r) => relay.server.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    relay.closeAll();
    relay.server.close();
  });
  const { port } = relay.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const ac = new AbortController();
  t.after(() => ac.abort());
  const streamRes = await fetch(`${base}/internal/stream?all=1&replay=0`, {
    headers: { "x-cloud-acp-secret": secret },
    signal: ac.signal,
  });
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  (async () => {
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (frame.includes("event: permission_request")) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (!dataLine) continue;
            const data = JSON.parse(dataLine.slice(5).trim()) as { requestId: string };
            await fetch(`${base}/internal/decide`, {
              method: "POST",
              headers: { "content-type": "application/json", "x-cloud-acp-secret": secret },
              body: JSON.stringify({ requestId: data.requestId, decision: "allow" }),
            });
          }
        }
      }
    } catch {}
  })();

  const remoteProc = spawn(process.execPath, [scriptPath, "PermissionRequest"], {
    cwd: repo,
    env: {
      ...process.env,
      CLAUDE_CODE_REMOTE: "true",
      CLOUD_ACP_HOOK_URL: base,
      CLOUD_ACP_HOOK_SECRET: secret,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  remoteProc.stdin.end(JSON.stringify({
    hook_event_name: "PermissionRequest",
    session_id: "vm-script-1",
    tool_name: "Bash",
    tool_input: { command: "echo hi" },
  }));
  let stdout = "";
  remoteProc.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
  const [code] = await once(remoteProc, "close");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
    },
  });
});
