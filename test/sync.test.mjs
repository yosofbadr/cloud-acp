import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import {
  extractAllClaudeSessionIds,
  extractClaudeSessionId,
  findLocalRepoBySlug,
  formatCompactCloudPrompt,
  materializeTranscriptImages,
  parseClaudeTranscript,
  parseRepoSlug,
  resolveRepoForSession,
} from "../src/claude-transcript.mjs";
import { syncGithubCloudSessions } from "../src/github-watch.mjs";
import { Sessions, sessionIdForRemote } from "../src/sessions.mjs";
import { syncSessionsToT3 } from "../src/t3-sync.mjs";

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./provider-fixture.mjs", import.meta.url));

async function makeTempGitRepo(t, slug = "example/demo-app") {
  const root = await mkdtemp(join(tmpdir(), "cloud-acp-sync-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, slug.split("/")[1]);
  await execFile("git", ["init", "-q", repo]);
  await execFile("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  await execFile("git", ["-C", repo, "config", "user.name", "Test"]);
  await execFile("git", ["-C", repo, "remote", "add", "origin", `git@github.com:${slug}.git`]);
  await writeFile(join(repo, "README.md"), "# demo\n");
  await execFile("git", ["-C", repo, "add", "README.md"]);
  await execFile("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  return { root, repo };
}

test("parseClaudeTranscript extracts conversation events, turnComplete, and drops teleport noise", () => {
  const runningSample = [
    JSON.stringify({ type: "user", uuid: "u1", gitBranch: "claude/demo", message: { role: "user", content: "Check suites" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] },
    }),
  ].join("\n");
  const running = parseClaudeTranscript(runningSample);
  assert.equal(running.turnComplete, false);
  assert.equal(running.hasStopMarker, false);

  const doneSample = [
    runningSample,
    JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a2",
      message: {
        role: "assistant",
        model: "claude-sonnet-5-6",
        content: [
          { type: "thinking", thinking: "Everything passed." },
          { type: "text", text: "FINISHED: suite exit 0" },
        ],
      },
    }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary" }),
    JSON.stringify({ type: "user", uuid: "u3", isMeta: true, message: { role: "user", content: "This session is being continued from another machine." } }),
    JSON.stringify({ type: "user", uuid: "u4", message: { role: "user", content: "<command-name>/usage</command-name>" } }),
    JSON.stringify({ type: "user", uuid: "u5", isCompactSummary: true, message: { role: "user", content: "Summary of earlier turns" } }),
    JSON.stringify({ type: "user", uuid: "u6", message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context.\nSummary:" } }),
    JSON.stringify({ type: "user", uuid: "u7", message: { role: "user", content: "abc123 toolu_99 stopped\n• Background shell command didn't finish before the previous session ended" } }),
    JSON.stringify({ type: "user", uuid: "u8", message: { role: "user", content: "<task-notification>done</task-notification>" } }),
  ].join("\n");

  const parsed = parseClaudeTranscript(doneSample);
  assert.equal(parsed.branch, "claude/demo");
  assert.equal(parsed.model, "claude-sonnet-5-6");
  assert.equal(parsed.title, "Check suites");
  assert.equal(parsed.turnComplete, true);
  assert.equal(parsed.hasStopMarker, true);
  assert.deepEqual(
    parsed.events.map((event) => event.kind),
    ["user", "tool_call", "tool_result", "thought", "assistant"],
  );
  assert.equal(parsed.events[4].text, "FINISHED: suite exit 0");
});

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("materializeTranscriptImages extracts Read/MCP images locally and strips raw base64 from transcript JSON", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cloud-acp-media-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sample = [
    JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "Capture screenshot" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      message: {
        role: "assistant",
        model: "claude-sonnet-5-6",
        content: [
          { type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: "/tmp/remote/shots/view-7000.png" } },
          { type: "tool_use", id: "toolu_mcp1", name: "mcp__browser__screenshot", input: { page: "home" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u2",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_read1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } }],
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_mcp1",
            content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }],
          },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a2",
      message: {
        role: "assistant",
        model: "claude-sonnet-5-6",
        content: [{ type: "text", text: "Captured:\n![home](/tmp/remote/shots/view-7000.png)" }],
      },
    }),
  ].join("\n");

  const parsed = parseClaudeTranscript(sample);
  const transcript = await materializeTranscriptImages(
    { remoteId: "session_01ImgTest", events: parsed.events },
    join(root, "media"),
  );

  const readCall = transcript.events.find((e) => e.toolCallId === "toolu_read1" && e.kind === "tool_call");
  const readResult = transcript.events.find((e) => e.toolCallId === "toolu_read1" && e.kind === "tool_result");
  const mcpResult = transcript.events.find((e) => e.toolCallId === "toolu_mcp1" && e.kind === "tool_result");
  const assistant = transcript.events.find((e) => e.kind === "assistant");

  assert.ok(readCall.localImagePath);
  assert.equal(basename(readCall.localImagePath), "view-7000.png");
  assert.equal(readResult.images.length, 1);
  assert.equal(readResult.images[0].data, undefined);
  assert.equal(readResult.images[0].localPath, readCall.localImagePath);
  assert.equal(mcpResult.images.length, 1);
  assert.equal(mcpResult.images[0].data, undefined);
  assert.ok(assistant.text.includes(`![home](${readCall.localImagePath})`));

  const diskBytes = await readFile(readCall.localImagePath);
  assert.equal(diskBytes.toString("base64"), TINY_PNG_BASE64);
});

test("materializeTranscriptImages follows Bash mv/cp renames and SendUserFile references", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cloud-acp-alias-media-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sample = [
    JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "Compare before and after" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      message: {
        role: "assistant",
        model: "claude-opus-5-6",
        content: [
          { type: "tool_use", id: "toolu_r1", name: "Read", input: { file_path: "/tmp/work/shots/zz-before.png" } },
          { type: "tool_use", id: "toolu_r2", name: "Read", input: { file_path: "/tmp/work/shots/zz-after.png" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u2",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_r1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } }] },
          { type: "tool_result", tool_use_id: "toolu_r2", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } }] },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a2",
      message: {
        role: "assistant",
        model: "claude-opus-5-6",
        content: [
          {
            type: "tool_use",
            id: "toolu_mv",
            name: "Bash",
            input: { command: "S=/tmp/work/shots; cd $S && mv zz-before.png card-before.png && cp zz-after.png \"$S/card-after.png\"" },
          },
          {
            type: "tool_use",
            id: "toolu_send",
            name: "SendUserFile",
            input: { files: ["/tmp/work/shots/card-before.png", "/tmp/work/shots/card-after.png"] },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u3",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_mv", content: "" },
          { type: "tool_result", tool_use_id: "toolu_send", content: "2 files delivered to user." },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a3",
      message: {
        role: "assistant",
        model: "claude-opus-5-6",
        content: [
          {
            type: "text",
            text: "![Before](/tmp/work/shots/card-before.png)\n![After](file:///tmp/work/shots/card-after.png)",
          },
        ],
      },
    }),
  ].join("\n");

  const parsed = parseClaudeTranscript(sample);
  const transcript = await materializeTranscriptImages(
    { remoteId: "session_01AliasTest", events: parsed.events },
    join(root, "media"),
  );

  const beforeCall = transcript.events.find((e) => e.toolCallId === "toolu_r1" && e.kind === "tool_call");
  const afterCall = transcript.events.find((e) => e.toolCallId === "toolu_r2" && e.kind === "tool_call");
  const sendResult = transcript.events.find((e) => e.toolCallId === "toolu_send" && e.kind === "tool_result");
  const assistant = transcript.events.find((e) => e.kind === "assistant");

  assert.ok(beforeCall.localImagePath);
  assert.ok(afterCall.localImagePath);
  assert.equal(sendResult.images.length, 2);
  assert.equal(sendResult.images[0].localPath, beforeCall.localImagePath);
  assert.equal(sendResult.images[1].localPath, afterCall.localImagePath);
  assert.equal(assistant.text, `![Before](${beforeCall.localImagePath})\n![After](${afterCall.localImagePath})`);
});

test("extractClaudeSessionId, extractAllClaudeSessionIds, parseRepoSlug, and compact prompt formatting", () => {
  assert.equal(
    extractClaudeSessionId("https://claude.ai/code/session_01ExampleDemo1234567890?from=cli"),
    "session_01ExampleDemo1234567890",
  );
  assert.equal(extractClaudeSessionId("session_AbC123"), "session_AbC123");
  assert.deepEqual(
    extractAllClaudeSessionIds(
      "Run 1: https://claude.ai/code/session_01Alpha111\nRun 2: https://claude.ai/code/session_01Beta222\nDup: https://claude.ai/code/session_01Alpha111",
    ),
    ["session_01Alpha111", "session_01Beta222"],
  );
  assert.equal(parseRepoSlug("git@github.com:Example/Demo-App.git"), "example/demo-app");
  assert.equal(parseRepoSlug("https://github.com/Example/Demo-App"), "example/demo-app");

  assert.equal(formatCompactCloudPrompt("Short prompt"), "> Short prompt");
  const longBrief = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a very long cloud brief`).join("\n");
  const compacted = formatCompactCloudPrompt(longBrief);
  assert.match(compacted, /more lines/);
  assert.equal(formatCompactCloudPrompt(longBrief, { fullPrompt: true }).split("\n").length, 12);
});

test("findLocalRepoBySlug and resolveRepoForSession resolve a local checkout", async (t) => {
  const { root, repo } = await makeTempGitRepo(t, "example/demo-app");
  const slug = await resolveRepoForSession("session_01DemoRepo", {
    claudeBin: fixture,
    env: { ...process.env, CLOUD_ACP_FIXTURE_WRONG_REPO_SLUG: "example/demo-app" },
  });
  assert.equal(slug, "example/demo-app");
  const found = await findLocalRepoBySlug(slug, { searchRoots: [root] });
  assert.equal(found, repo);
});

test("ACP attach, watch auto-poll, follow-up auto-poll, and session/load work end-to-end", { timeout: 15_000 }, async (t) => {
  const { root, repo } = await makeTempGitRepo(t, "example/demo-app");
  const stateDir = join(root, "state");
  const claudeConfigDir = join(root, "claude-home");
  const transcriptFile = join(root, "fixture-transcript.jsonl");

  const initialLines = [
    JSON.stringify({ type: "user", uuid: "u1", gitBranch: "claude/fixture", message: { role: "user", content: "Run the slow test suite" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] },
    }),
    JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "all green" }] } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a2",
      message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "thinking", thinking: "Tests passed." }, { type: "text", text: "FINISHED: suite exit 0" }] },
    }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary" }),
  ];
  await writeFile(transcriptFile, initialLines.join("\n") + "\n");

  const child = spawn(process.execPath, [cli, "claude"], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: stateDir,
      CLOUD_ACP_CLAUDE_BIN: fixture,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      CLOUD_ACP_POLL_MS: "50",
      CLOUD_ACP_FIXTURE_TRANSCRIPT_FILE: transcriptFile,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  const updates = [];
  const connection = acp.client({ name: "cloud-acp-sync-test" })
    .onNotification("session/update", ({ params }) => {
      updates.push(params.update);
    })
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  t.after(() => child.kill());

  const init = await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.agentCapabilities.loadSession, true);

  const { sessionId } = await connection.agent.request("session/new", {
    cwd: repo,
    mcpServers: [{ name: "t3-code", command: "node", args: [], env: [] }],
  });

  const watchResult = await connection.agent.request("session/prompt", {
    sessionId,
    prompt: [{
      type: "text",
      text:
        "<t3_code_instructions>\n## T3 Code orchestration\n</t3_code_instructions>\n\n" +
        "<user_request>\n[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n" +
        "watch https://claude.ai/code/session_Test123\n</user_request>" +
        "<runtime_info>In case you're asked: you are running in T3 Code.</runtime_info>",
    }],
  });
  assert.deepEqual(watchResult, { stopReason: "end_turn" });

  assert.ok(updates.some((u) => u.sessionUpdate === "tool_call" && u.name === "Bash"));
  assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
  assert.ok(updates.some((u) => u.sessionUpdate === "agent_thought_chunk"));
  assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("FINISHED: suite exit 0")));

  // Temporary teleport transcript under CLAUDE_CONFIG_DIR/projects must be cleaned up.
  const leftovers = await readdir(join(claudeConfigDir, "projects")).catch(() => []);
  assert.deepEqual(leftovers, []);

  // Follow-up in a git repo queues the prompt and auto-polls until the cloud reply arrives,
  // without echoing the user's own prompt back.
  updates.length = 0;
  const followUpReply = [
    ...initialLines,
    JSON.stringify({ type: "user", uuid: "u3", message: { role: "user", content: "--follow-up" } }),
    JSON.stringify({ type: "assistant", uuid: "a3", message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "text", text: "Follow-up reply from cloud" }] } }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary" }),
  ];
  await writeFile(transcriptFile, followUpReply.join("\n") + "\n");

  await connection.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "--follow-up" }],
  });
  assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("Follow-up reply from cloud")));
  assert.ok(!updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("Cloud task")));

  // session/load replays full history with user_message_chunk.
  updates.length = 0;
  await connection.agent.request("session/load", { sessionId, cwd: repo, mcpServers: [] });
  assert.ok(updates.some((u) => u.sessionUpdate === "user_message_chunk" && u.content.text === "Run the slow test suite"));
  assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("Follow-up reply from cloud")));

  // Context compaction can shrink transcript length with new UUIDs; key-based delta tracking
  // must still stream post-compaction events and materialize Read/MCP images locally.
  updates.length = 0;
  const compactedWithImages = [
    JSON.stringify({
      type: "user",
      uuid: "c0",
      isCompactSummary: true,
      message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context." },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "c1",
      message: {
        role: "assistant",
        model: "claude-sonnet-5-6",
        content: [
          { type: "tool_use", id: "toolu_img_read", name: "Read", input: { file_path: "/tmp/vm/shot-1.png" } },
          { type: "tool_use", id: "toolu_img_mcp", name: "mcp__preview__shot", input: {} },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "c2",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_img_read",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } }],
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_img_mcp",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } }],
          },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "c3",
      message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "text", text: "Post-compaction screenshot checked" }] },
    }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary" }),
  ];
  await writeFile(transcriptFile, compactedWithImages.join("\n") + "\n");

  await connection.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "/sync" }],
  });
  const readCallUpdate = updates.find((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "toolu_img_read");
  assert.ok(readCallUpdate?.locations?.[0]?.path);
  assert.equal(basename(readCallUpdate.locations[0].path), "shot-1.png");
  assert.equal(readCallUpdate.rawInput.file_path, readCallUpdate.locations[0].path);
  assert.equal(readCallUpdate.rawInput.remote_file_path, "/tmp/vm/shot-1.png");

  const mcpResultUpdate = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "toolu_img_mcp");
  assert.equal(mcpResultUpdate?.rawOutput?.[0]?.type, "image");
  assert.equal(mcpResultUpdate?.content?.[0]?.content?.type, "image");
  assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("Post-compaction screenshot checked")));

  child.stdin.end();
  assert.deepEqual(await done, [0, null]);
});

test("t3-sync registers and creates/refreshes T3 threads via t3 CLI", async (t) => {
  const { root, repo } = await makeTempGitRepo(t, "example/demo-app");
  const stateDir = join(root, "state");

  const t3Fixture = join(root, "fake-t3");
  await writeFile(
    t3Fixture,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[1] === "start") {
  console.log(JSON.stringify({ threadId: "thr_fixture_1" }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`,
  );
  await chmod(t3Fixture, 0o755);

  const sessions = new Sessions(join(stateDir, "claude"));
  await sessions.upsertRemote("claude", {
    remoteId: "session_01SyncDemo",
    cwd: repo,
    title: "Nightly slow suites",
    status: "Running",
    repo: "example/demo-app",
  });

  const stored = await sessions.get(sessionIdForRemote("claude", "session_01SyncDemo"));
  assert.equal(stored.cwd, repo);

  const firstSync = await syncSessionsToT3({
    sessions,
    providerId: "acpRegistry_claude_cloud",
    t3Bin: t3Fixture,
    searchRoots: [root],
  });
  assert.equal(firstSync[0].action, "created");
  assert.equal(firstSync[0].threadId, "thr_fixture_1");

  const secondSync = await syncSessionsToT3({
    sessions,
    providerId: "acpRegistry_claude_cloud",
    t3Bin: t3Fixture,
    searchRoots: [root],
  });
  assert.equal(secondSync[0].action, "synced");
});

test("watch-github discovers CI sessions from statuses, logs, and issues without duplicates", async (t) => {
  const { root } = await makeTempGitRepo(t, "example/demo-app");
  const stateDir = join(root, "state");

  const ghFixture = join(root, "fake-gh");
  await writeFile(
    ghFixture,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "run" && args[1] === "list") {
  console.log(JSON.stringify([{
    databaseId: 42,
    displayTitle: "CI suites",
    workflowName: "suites",
    status: "completed",
    conclusion: "failure",
    headSha: "abc123",
    headBranch: "main",
    createdAt: "2026-12-26T18:00:00Z",
  }]));
} else if (args[0] === "api" && args[1].endsWith("/statuses")) {
  console.log(JSON.stringify([{
    context: "cloud-browser",
    state: "failure",
    target_url: "https://claude.ai/code/session_01CiStatus111",
    updated_at: "2026-12-26T18:05:00Z",
  }]));
} else if (args[0] === "api" && args[1].endsWith("/check-runs")) {
  console.log(JSON.stringify({ check_runs: [] }));
} else if (args[0] === "run" && args[1] === "view") {
  console.log("browser-2: failed (https://claude.ai/code/session_01CiLog222)");
} else if (args[0] === "issue" && args[1] === "list") {
  console.log(JSON.stringify([{
    number: 9,
    title: "Slow suite failed on main",
    body: "See https://claude.ai/code/session_01CiIssue333 for details",
    updatedAt: "2026-12-26T18:06:00Z",
  }]));
}
`,
  );
  await chmod(ghFixture, 0o755);

  const t3Fixture = join(root, "fake-t3");
  await writeFile(
    t3Fixture,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(JSON.stringify({ threadId: "thr_" + args[args.length - 1].split(" ").at(-1) }));
`,
  );
  await chmod(t3Fixture, 0o755);

  const sessions = new Sessions(join(stateDir, "claude"));
  const first = await syncGithubCloudSessions({
    sessions,
    repo: "example/demo-app",
    workflow: "suites.yml",
    failuresOnly: true,
    includeIssues: true,
    providerId: "acpRegistry_claude_cloud",
    ghBin: ghFixture,
    t3Bin: t3Fixture,
    searchRoots: [root],
  });
  assert.equal(first.discoveredCount, 3);
  assert.deepEqual(first.results.map((r) => [r.remoteId, r.source, r.action]), [
    ["session_01CiStatus111", "commit-status", "created"],
    ["session_01CiLog222", "workflow-log", "created"],
    ["session_01CiIssue333", "issue", "created"],
  ]);

  const second = await syncGithubCloudSessions({
    sessions,
    repo: "example/demo-app",
    workflow: "suites.yml",
    failuresOnly: true,
    includeIssues: true,
    providerId: "acpRegistry_claude_cloud",
    ghBin: ghFixture,
    t3Bin: t3Fixture,
    searchRoots: [root],
  });
  assert.deepEqual(second.results.map((r) => r.action), ["already_open", "already_open", "already_open"]);
});

test("ACP session/new exposes Anthropic models and reasoning effort, supports set_config_option, and avoids empty probe files", { timeout: 10_000 }, async (t) => {
  const { root, repo } = await makeTempGitRepo(t, "example/demo-app");
  const stateDir = join(root, "state");

  const child = spawn(process.execPath, [cli, "claude"], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: stateDir,
      CLOUD_ACP_CLAUDE_BIN: fixture,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  t.after(() => child.kill());

  const connection = acp.client({ name: "cloud-acp-config-test" })
    .onNotification("session/update", () => {})
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));

  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const created = await connection.agent.request("session/new", { cwd: repo, mcpServers: [] });
  assert.ok(created.sessionId);
  assert.ok(Array.isArray(created.configOptions));

  const modelOpt = created.configOptions.find((o) => o.category === "model");
  const effortOpt = created.configOptions.find((o) => o.category === "thought_level");
  assert.ok(modelOpt && modelOpt.options.some((o) => o.value === "opus") && modelOpt.options.some((o) => o.value === "sonnet"));
  assert.ok(effortOpt && effortOpt.options.some((o) => o.value === "high") && effortOpt.options.some((o) => o.value === "max"));

  const updatedModel = await connection.agent.request("session/set_config_option", {
    sessionId: created.sessionId,
    configId: "model",
    value: "sonnet",
  });
  assert.equal(updatedModel.configOptions.find((o) => o.id === "model").currentValue, "sonnet");

  const updatedEffort = await connection.agent.request("session/set_config_option", {
    sessionId: created.sessionId,
    configId: "thought_level",
    value: "max",
  });
  assert.equal(updatedEffort.configOptions.find((o) => o.id === "thought_level").currentValue, "max");

  // Unstarted probe sessions must NOT leave empty JSON files on disk.
  const files = await readdir(join(stateDir, "claude")).catch(() => []);
  assert.deepEqual(files.filter((f) => f.endsWith(".json")), []);

  child.stdin.end();
  assert.deepEqual(await done, [0, null]);
});

test("CLI setup, setup --install --dry-run, doctor, and open --dry-run work cleanly", async (t) => {
  const { root, repo } = await makeTempGitRepo(t, "example/demo-app");
  const stateDir = join(root, "state");

  const setup = await execFile(process.execPath, [cli, "setup"], {
    env: { ...process.env, CLOUD_ACP_STATE_DIR: stateDir },
  });
  assert.match(setup.stdout, /cloud-acp \d+\.\d+\.\d+ setup check/);
  assert.match(setup.stdout, /agent_servers/);

  const setupInstallDry = await execFile(
    process.execPath,
    [cli, "setup", "--install", "--dry-run", "--no-funnel", "--no-t3", "--no-skills", "--json"],
    { env: { ...process.env, CLOUD_ACP_STATE_DIR: stateDir } },
  );
  const drySummary = JSON.parse(setupInstallDry.stdout);
  assert.equal(drySummary.dryRun, true);
  assert.ok(drySummary.secretFile);

  const openDry = await execFile(
    process.execPath,
    [cli, "open", "https://claude.ai/code/session_01OpenDryRun", "--cwd", repo, "--title", "CI failure", "--dry-run", "--json"],
    { env: { ...process.env, CLOUD_ACP_STATE_DIR: stateDir } },
  );
  const parsed = JSON.parse(openDry.stdout);
  assert.equal(parsed.action, "would_create");
  assert.equal(parsed.remoteId, "session_01OpenDryRun");
  assert.equal(parsed.cwd, repo);
});
