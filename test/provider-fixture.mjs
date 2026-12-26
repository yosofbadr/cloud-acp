#!/usr/bin/env node

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const codexId = "87f80609-ce9a-4a47-8fb4-d433f525b130";
const claudeId = "session_Test123";
const args = process.argv.slice(2);

if (args[0] === "auth" && args[1] === "login") {
  console.log("fixture claude auth login ok");
} else if (args[0] === "login" && args.length === 1) {
  console.log("fixture codex login ok");
} else if (args[0] === "exec") {
  const resumed = args.includes("resume");
  assert.deepEqual(args, resumed
    ? ["exec", "--cloud", "--json", "resume", "--", codexId, "-"]
    : ["exec", "--cloud", "--json", "--cloud-env", "env_fixture", "--", "-"]);

  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const send = (event) => console.log(JSON.stringify(event));
  send({ type: "thread.started", thread_id: codexId });
  send({ type: "item.completed", item: { type: "agent_message", text: (resumed ? "Resumed: " : "Started: ") + input } });
  if (input === "Wait for cancellation") {
    const keepalive = setInterval(() => {}, 60_000);
    await once(process, "SIGINT");
    clearInterval(keepalive);
  } else if (input === "Fail after creating a thread") {
    send({ type: "turn.failed", error: { message: "Test provider failure" } });
    process.exitCode = 1;
  } else {
    send({ type: "turn.completed", usage: {} });
  }
} else if (args[0] === "--cloud") {
  assert.equal(process.stdout.isTTY, true);
  if (args[1] === "Task:\nUntrusted workspace") {
    console.log("Quick\x1b[8Gsafety\x1b[15Gcheck: Is this a project you created or one you trust?");
  } else {
    assert.deepEqual(args, ["--cloud", "Task:\nFirst Claude prompt"]);
    console.log("\x1b[32mView:\x1b[0m https://claude.ai/code/" + claudeId + "?from=cli");
  }
} else if (args.includes("--teleport")) {
  const idx = args.indexOf("--teleport");
  const remoteId = args[idx + 1];
  if (process.env.CLOUD_ACP_FIXTURE_WRONG_REPO_SLUG && process.cwd().includes("cloud-acp-probe-")) {
    console.error(`Run claude --teleport ${remoteId} from a checkout of ${process.env.CLOUD_ACP_FIXTURE_WRONG_REPO_SLUG}.`);
    console.error("This repo is example/cloud-acp-probe.");
    process.exitCode = 1;
  } else {
    const configDir = process.env.CLAUDE_CONFIG_DIR;
    assert.ok(configDir, "Expected CLAUDE_CONFIG_DIR in teleport fixture");
    const localId = "11111111-2222-4333-8444-555555555555";
    const projectDir = join(configDir, "projects", "-tmp-fixture");
    await mkdir(projectDir, { recursive: true });
    const fixtureLines = process.env.CLOUD_ACP_FIXTURE_TRANSCRIPT_FILE
      ? (await readFile(process.env.CLOUD_ACP_FIXTURE_TRANSCRIPT_FILE, "utf8")).trim()
      : process.env.CLOUD_ACP_FIXTURE_TRANSCRIPT || [
      JSON.stringify({ type: "session-owner", sessionId: localId }),
      JSON.stringify({
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-26T18:29:26.000Z",
        gitBranch: "claude/fixture-branch",
        message: { role: "user", content: "Run the slow test suite" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-26T18:29:28.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u2",
        timestamp: "2026-12-26T18:29:35.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "all green" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a2",
        timestamp: "2026-12-26T18:29:36.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [
            { type: "thinking", thinking: "Tests passed cleanly." },
            { type: "text", text: "FINISHED: suite exit 0" },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u3",
        isMeta: true,
        message: { role: "user", content: "This session is being continued from another machine." },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u4",
        message: { role: "user", content: "<command-name>/cost</command-name>" },
      }),
    ].join("\n");
    await writeFile(join(projectDir, `${localId}.jsonl`), fixtureLines + "\n", "utf8");
    console.log(JSON.stringify({ is_error: false, session_id: localId }));
  }
} else {
  assert.deepEqual(args, ["-p", "--cloud", claudeId, "--output-format", "json"]);
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  assert.equal(input, "--follow-up");
  console.log(JSON.stringify({ ok: true, session_id: claudeId }));
}
