#!/usr/bin/env node

import assert from "node:assert/strict";
import { once } from "node:events";

const codexId = "87f80609-ce9a-4a47-8fb4-d433f525b130";
const claudeId = "session_Test123";
const args = process.argv.slice(2);

if (args[0] === "exec") {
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
    await once(process, "SIGINT");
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
} else {
  assert.deepEqual(args, ["-p", "--cloud", claudeId, "--output-format", "json"]);
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  assert.equal(input, "--follow-up");
  console.log(JSON.stringify({ ok: true, session_id: claudeId }));
}
