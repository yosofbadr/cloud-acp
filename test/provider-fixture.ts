#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const codexId = "87f80609-ce9a-4a47-8fb4-d433f525b130";
const claudeId = "session_Test123";
const args = process.argv.slice(2);

async function workspaceTrusted(): Promise<boolean> {
  if (process.env.CLOUD_ACP_FIXTURE_TRUST === "never") return false;
  const config = await readFile(join(process.env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8").then(JSON.parse).catch(() => ({}));
  const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  return config.projects?.[await realpath(dirname(commonDir))]?.hasTrustDialogAccepted === true;
}

if (args[0] === "auth" && args[1] === "login") {
  console.log("fixture claude auth login ok");
} else if (args[0] === "login" && args.length === 1) {
  console.log("fixture codex login ok");
} else if (args[0] === "app-server") {
  if (process.env.CLOUD_ACP_FIXTURE_CODEX_MODELS === "unsupported") process.exit(2);
  if (process.env.CLOUD_ACP_FIXTURE_CODEX_MODELS === "hang") {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 60_000);
  }
  if (process.env.CLOUD_ACP_FIXTURE_CODEX_LOG) await appendFile(process.env.CLOUD_ACP_FIXTURE_CODEX_LOG, `${process.pid}\n`, "utf8");
  const efforts = (...levels: string[]) => levels.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
  const pages: Record<string, unknown> = {
    first: {
      data: [
        { id: "gpt-next", model: "gpt-next", displayName: "GPT-Next", description: "Newest", hidden: false, supportedReasoningEfforts: efforts("low", "xhigh", "ultra") },
        { id: "gpt-internal", model: "gpt-internal", displayName: "Internal", hidden: true, supportedReasoningEfforts: efforts("low") },
      ],
      nextCursor: "page2",
    },
    page2: {
      data: [{ id: "gpt-small", model: "gpt-small", displayName: "GPT-Small", description: "Fast", hidden: false, supportedReasoningEfforts: efforts("low", "max") }],
      nextCursor: null,
    },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (process.env.CLOUD_ACP_FIXTURE_CODEX_MODELS === "hang") continue;
    if (message.method === "model/list" && process.env.CLOUD_ACP_FIXTURE_CODEX_MODELS === "error") {
      console.log(JSON.stringify({ id: message.id, error: { code: -32601, message: "Method not found" } }));
    } else if (message.method === "initialize") {
      console.log(JSON.stringify({ method: "configWarning", params: {} }));
      console.log(JSON.stringify({ id: message.id, result: {} }));
    } else if (message.method === "model/list") {
      console.log(JSON.stringify({ id: message.id, result: pages[message.params.cursor ?? "first"] }));
    }
  }
} else if (args[0] === "exec") {
  const resumed = args.includes("resume");
  if (process.env.CLOUD_ACP_FIXTURE_ECHO_CODEX_ARGS === "1") {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify({ type: "thread.started", thread_id: codexId }));
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `ARGS:${JSON.stringify(args)} INPUT:${input}` } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: {} }));
    process.exit(0);
  }
  assert.deepEqual(args, resumed
    ? ["exec", "--cloud", "--json", "resume", "--", codexId, "-"]
    : ["exec", "--cloud", "--json", "--env", "env_fixture", "--", "-"]);

  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const send = (event: unknown): void => console.log(JSON.stringify(event));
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
  const attempt = process.env.CLOUD_ACP_FIXTURE_LAUNCH_LOG
    ? (await readFile(process.env.CLOUD_ACP_FIXTURE_LAUNCH_LOG, "utf8").catch(() => "")).split("\n").length
    : 0;
  if (process.env.CLOUD_ACP_FIXTURE_LAUNCH_LOG) {
    await appendFile(process.env.CLOUD_ACP_FIXTURE_LAUNCH_LOG, "launch\n", "utf8");
  }
  if (process.env.CLOUD_ACP_FIXTURE_TRUST && !(await workspaceTrusted())) {
    await appendFile(process.env.CLOUD_ACP_FIXTURE_TRUST_LOG!, `${process.pid}\n`, "utf8");
    // Like the real prompt: words placed by column, no final newline, and a wait for a key.
    process.stdout.write("\x1b[2J\x1b[1GTrust\x1b[7Gthis\x1b[12Gfolder?");
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  } else if (attempt > 0 && attempt <= Number(process.env.CLOUD_ACP_FIXTURE_LAUNCH_TIMEOUTS || 0)) {
    if (process.env.CLOUD_ACP_FIXTURE_LAUNCH_ACCEPTED === "1") {
      if (process.env.CLOUD_ACP_FIXTURE_LAUNCH_PUSHES === "1") {
        execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "cloud work"]);
        execFileSync("git", ["push", "-q", "origin", "HEAD"], { stdio: "ignore" });
      }
      await writeFile(process.env.CLOUD_ACP_FIXTURE_RPC_STATE_FILE!, JSON.stringify({
        session: {
          id: claudeId,
          title: "Accepted late",
          status: "idle",
          lifecycle_status: "active",
          worker_status: "idle",
          environment_kind: "anthropic_cloud",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        entries: [
          { type: "user", uuid: "l1", message: { role: "user", content: args[1] } },
          { type: "assistant", uuid: "l2", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "Late session finished." }] } },
        ],
      }), "utf8");
    }
    console.error("Error: Cloud session create failed: timeout of 15000ms exceeded");
    process.exitCode = 1;
  } else if (args[1].startsWith("Task:\nUntrusted workspace\n\n")) {
    console.log("Quick\x1b[8Gsafety\x1b[15Gcheck: Is this a project you created or one you trust?");
  } else if (process.env.CLOUD_ACP_FIXTURE_ECHO_CLAUDE_ARGS === "1") {
    console.log("CLAUDE_ARGS:" + JSON.stringify(args));
    console.log("\x1b[32mView:\x1b[0m https://claude.ai/code/" + claudeId + "?from=cli");
  } else {
    assert.match(args[1], /^Task:\nFirst Claude prompt\n\n\(A coordinating agent started this session\./);
    assert.deepEqual([args[0], ...args.slice(2)], ["--cloud", "--permission-mode", "auto", "-n", "First Claude prompt"]);
    console.log("\x1b[32mView:\x1b[0m https://claude.ai/code/" + claudeId + "?from=cli");
  }
} else if (args.includes("--teleport")) {
  if (process.env.CLOUD_ACP_FIXTURE_TELEPORT_LOG) {
    await appendFile(process.env.CLOUD_ACP_FIXTURE_TELEPORT_LOG, "teleport\n", "utf8");
  }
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
} else if (args.includes("--input-format") && args.includes("stream-json")) {
  if (process.env.CLOUD_ACP_FIXTURE_CLOUD_RPC !== "1") {
    process.exitCode = 1;
  } else {
    if (process.env.CLOUD_ACP_FIXTURE_RPC_SPAWN_LOG) {
      await appendFile(process.env.CLOUD_ACP_FIXTURE_RPC_SPAWN_LOG, "spawn\n", "utf8");
    }
    let buf = "";
    process.stdin.setEncoding("utf8");
    const respond = (id: string, subtype: "success" | "error", payload: unknown): void => {
      console.log(JSON.stringify({
        type: "control_response",
        response: subtype === "success"
          ? { request_id: id, subtype: "success", response: payload }
          : { request_id: id, subtype: "error", error: payload },
      }));
    };
    interface FixtureSession {
      id: string;
      title: string;
      status: string;
      lifecycle_status: string;
      worker_status: string;
      environment_kind: string;
      repository: { owner: string; name: string };
      branch: string;
      current_branch?: string;
      model?: string;
      effort_level?: string;
      updated_at: string;
      last_event_at?: string;
      created_at?: string;
      summary?: { needs_action?: string };
    }
    const defaultSessions: FixtureSession[] = [
      {
        id: "session_CloudActive1",
        title: "Fix mobile layout",
        status: "requires_action",
        lifecycle_status: "active",
        worker_status: "requires_action",
        environment_kind: "anthropic_cloud",
        repository: { owner: "example", name: "demo-repo" },
        branch: "claude/mobile-fix",
        current_branch: "claude/mobile-fix-v2",
        model: "claude-opus-5-6",
        effort_level: "high",
        updated_at: "2026-12-26T20:00:00.000Z",
        last_event_at: "2026-12-26T20:01:00.000Z",
      },
      {
        id: "session_LocalBridge1",
        title: "Local remote-control",
        status: "idle",
        lifecycle_status: "active",
        worker_status: "idle",
        environment_kind: "bridge",
        repository: { owner: "example", name: "demo-repo" },
        branch: "main",
        updated_at: "2026-12-26T19:00:00.000Z",
      },
      {
        id: "session_Archived1",
        title: "Old archived task",
        status: "archived",
        lifecycle_status: "archived",
        worker_status: "idle",
        environment_kind: "anthropic_cloud",
        repository: { owner: "example", name: "demo-repo" },
        branch: "main",
        updated_at: "2026-12-20T10:00:00.000Z",
      },
    ];
    const readDynamicState = async (): Promise<{
      session?: FixtureSession;
      entries?: unknown[];
      failNext?: Array<"error" | "exit" | "hang">;
    } | null> => {
      if (!process.env.CLOUD_ACP_FIXTURE_RPC_STATE_FILE) return null;
      const raw = await readFile(process.env.CLOUD_ACP_FIXTURE_RPC_STATE_FILE, "utf8");
      return JSON.parse(raw) as {
        session?: FixtureSession;
        entries?: unknown[];
        failNext?: Array<"error" | "exit" | "hang">;
      };
    };
    const consumeScriptedFailure = async (): Promise<"error" | "exit" | "hang" | null> => {
      const stateFile = process.env.CLOUD_ACP_FIXTURE_RPC_STATE_FILE;
      if (!stateFile) return null;
      const state = await readDynamicState();
      if (!state || !Array.isArray(state.failNext) || state.failNext.length === 0) return null;
      const next = state.failNext.shift()!;
      await writeFile(stateFile, JSON.stringify(state), "utf8");
      return next;
    };
    for await (const chunk of process.stdin) {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { request_id: string; request?: Record<string, unknown> };
        const reqId = msg.request_id;
        const req = msg.request || {};
        const delayMs = Number(process.env.CLOUD_ACP_FIXTURE_RPC_DELAY_MS || 0);
        if (delayMs > 0 && req.subtype !== "initialize") {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (process.env.CLOUD_ACP_FIXTURE_RPC_HANG_SUBTYPE && req.subtype === process.env.CLOUD_ACP_FIXTURE_RPC_HANG_SUBTYPE) {
          continue;
        }
        if (req.subtype === "initialize") {
          respond(reqId, "success", { ok: true });
        } else if (req.subtype === "list_cloud_sessions") {
          const listed = (await readDynamicState())?.session;
          const all: FixtureSession[] = listed ? [listed] : process.env.CLOUD_ACP_FIXTURE_CLOUD_SESSIONS
            ? (JSON.parse(process.env.CLOUD_ACP_FIXTURE_CLOUD_SESSIONS) as FixtureSession[])
            : defaultSessions;
          if (!req.cursor && all.length > 2) {
            respond(reqId, "success", { status: "ok", sessions: all.slice(0, 2), next_cursor: "page2" });
          } else if (req.cursor === "page2") {
            respond(reqId, "success", { status: "ok", sessions: all.slice(2), next_cursor: null });
          } else {
            respond(reqId, "success", { status: "ok", sessions: all, next_cursor: null });
          }
        } else if (req.subtype === "get_cloud_session") {
          const failure = await consumeScriptedFailure();
          if (failure === "exit") {
            process.exit(1);
          } else if (failure === "hang") {
            continue;
          } else if (failure === "error") {
            respond(reqId, "error", "Temporary upstream failure");
            continue;
          }
          const dynamic = await readDynamicState();
          if (dynamic?.session) {
            respond(reqId, "success", {
              status: "ok",
              title: dynamic.session.title,
              branch: dynamic.session.branch,
              environment_kind: dynamic.session.environment_kind,
              session: dynamic.session,
            });
            continue;
          }
          const all: FixtureSession[] = process.env.CLOUD_ACP_FIXTURE_CLOUD_SESSIONS
            ? (JSON.parse(process.env.CLOUD_ACP_FIXTURE_CLOUD_SESSIONS) as FixtureSession[])
            : defaultSessions;
          const found = all.find((s) => s.id === req.session_id) || all[0];
          respond(reqId, "success", {
            status: "ok",
            title: found.title,
            branch: found.branch,
            environment_kind: found.environment_kind,
            session: found,
          });
        } else if (req.subtype === "get_cloud_session_transcript") {
          if (process.env.CLOUD_ACP_FIXTURE_RPC_CALL_LOG) {
            await appendFile(process.env.CLOUD_ACP_FIXTURE_RPC_CALL_LOG, `transcript:${String(req.session_id)}\n`, "utf8");
          }
          const dynamic = await readDynamicState();
          const entries: unknown[] = dynamic?.entries
            ? dynamic.entries
            : process.env.CLOUD_ACP_FIXTURE_RPC_ENTRIES
              ? (JSON.parse(process.env.CLOUD_ACP_FIXTURE_RPC_ENTRIES) as unknown[])
              : [
                  { type: "user", uuid: "ru1", timestamp: "2026-12-26T20:00:00.000Z", sessionId: "vm-rpc-1", message: { role: "user", content: "Fix mobile layout" } },
                  { type: "assistant", uuid: "ra1", timestamp: "2026-12-26T20:00:10.000Z", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "Updated layout and pushed." }] } },
                ];
          if (!req.cursor && entries.length > 1 && !dynamic?.entries) {
            respond(reqId, "success", { status: "ok", entries: entries.slice(0, 1), next_cursor: "tpage2" });
          } else if (req.cursor === "tpage2" && !dynamic?.entries) {
            respond(reqId, "success", { status: "ok", entries: entries.slice(1), next_cursor: null });
          } else {
            respond(reqId, "success", { status: "ok", entries, next_cursor: null });
          }
        } else {
          respond(reqId, "error", `Unknown subtype: ${String(req.subtype)}`);
        }
      }
    }
  }
} else {
  assert.deepEqual(args, ["-p", "--cloud", claudeId, "--output-format", "json"]);
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const stateFile = process.env.CLOUD_ACP_FIXTURE_RPC_STATE_FILE;
  if (stateFile) {
    const state = JSON.parse(await readFile(stateFile, "utf8")) as { entries: unknown[]; replies?: string[]; sent?: string[]; busy?: boolean; rejects?: string };
    if (state.rejects === input) {
      console.log(JSON.stringify({ ok: false, error: `Rejected ${input}` }));
      process.exit(1);
    }
    const sent = [...(state.sent ?? []), input];
    const setting = input.match(/^(\/(?:model|effort)) (.+)$/);
    const [reply = "Done.", ...replies] = setting ? ["", ...state.replies ?? []] : state.replies ?? [];
    const entries = setting ? [
      ...state.entries,
      { type: "system", subtype: "local_command", uuid: `sent-${sent.length}`, content: `<command-name>${setting[1]}</command-name>\n<command-args>${setting[2]}</command-args>` },
      { type: "system", subtype: "local_command", uuid: `reply-${sent.length}`, content: `<local-command-stdout>Set ${setting[1]} to ${setting[2]}</local-command-stdout>` },
    ] : state.busy ? state.entries : [
      ...state.entries,
      { type: "user", uuid: `sent-${sent.length}`, message: { role: "user", content: input } },
      { type: "assistant", uuid: `reply-${sent.length}`, message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: reply }] } },
    ];
    await writeFile(`${stateFile}.next`, JSON.stringify({ ...state, entries, replies, sent }), "utf8");
    await rename(`${stateFile}.next`, stateFile);
  } else {
    assert.equal(input, "--follow-up");
  }
  console.log(JSON.stringify({ ok: true, session_id: claudeId }));
}
