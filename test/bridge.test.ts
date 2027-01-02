import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import { shareImages } from "../dist/claude-images.js";
import { readableTerminalText, resolveTrustFolders, saveWorkspaceTrust, showsTrustPrompt } from "../dist/workspace-trust.js";

const hasPtyLaunch = process.platform === "darwin" || process.platform === "linux";
const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./provider-fixture.js", import.meta.url));

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cloud-acp-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

type AnswerForm = (request: acp.CreateElicitationRequest) => acp.CreateElicitationResponse | Promise<acp.CreateElicitationResponse>;

type AnswerPermission = (request: acp.RequestPermissionRequest) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>;

async function connect(
  t: TestContext,
  provider: "codex" | "claude",
  cwd: string,
  env: NodeJS.ProcessEnv = {},
  answerForm?: AnswerForm,
  answerPermission?: AnswerPermission,
) {
  const child = spawn(process.execPath, [cli, provider], {
    env: {
      ...process.env,
      CLOUD_ACP_STATE_DIR: join(cwd, "state"),
      CLOUD_ACP_CODEX_BIN: fixture,
      CLOUD_ACP_CODEX_ENV: "env_fixture",
      CLOUD_ACP_CLAUDE_BIN: fixture,
      CLOUD_ACP_ALLOW_NO_REPO: "1",
      ...env,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  const text: string[] = [];
  const onChunk = new Set<(chunk: string) => void>();
  const toolUpdates: acp.SessionUpdate[] = [];
  const app = acp.client({ name: "cloud-acp-test" });
  if (answerPermission) app.onRequest("session/request_permission", ({ params }) => answerPermission(params));
  const connection = app
    .onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate.startsWith("tool_call")) toolUpdates.push(params.update);
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        text.push(params.update.content.text);
        for (const listener of onChunk) listener(params.update.content.text);
      }
    })
    .onRequest("elicitation/create", ({ params }) => {
      assert.ok(answerForm, "The client did not offer forms");
      return answerForm(params);
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
  t.after(() => child.kill());
  const result = await connection.agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: answerForm ? { elicitation: { form: {} } } : {},
  });
  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.agentCapabilities?.sessionCapabilities, { list: {}, resume: {} });

  return {
    text,
    toolUpdates,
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
  skip: !hasPtyLaunch,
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

test("model and effort picks reach a running Claude session once, and Ultracode covers the first turn too", {
  timeout: 20_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, "Done.", []);
  const launchArgs = join(cwd, "args");
  const claude = join(cwd, "claude");
  await writeFile(claude, `#!/bin/sh\n[ "$1" = "--cloud" ] && printf '%s\\n' "$@" > '${launchArgs}'\nexec '${fixture}' "$@"\n`, { mode: 0o755 });
  const client = await connect(t, "claude", await githubCheckout(t), {
    ...cloud.env,
    CLOUD_ACP_CLAUDE_BIN: claude,
    CLOUD_ACP_FIXTURE_ECHO_CLAUDE_ARGS: "1",
  });
  const { sessionId } = await client.newSession();
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "ultracode" });
  await client.prompt(sessionId, "Audit the app");
  await client.prompt(sessionId, "Fix them");
  await client.prompt(sessionId, "Check again");
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "high" });
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "sonnet" });
  await client.prompt(sessionId, "Now tidy up");

  const launched = await readFile(launchArgs, "utf8");
  assert.match(launched, /^--cloud\nTask:\nAudit the app\n\nultracode\n\n/);
  assert.match(launched, /\n--effort\nxhigh\n/);
  assert.deepEqual(await cloud.sent(), [
    "/effort ultracode", "Fix them", "Check again", "/model sonnet", "/effort high", "Now tidy up",
  ]);
  await client.close();
});

test("Ultracode configured by environment reaches the follow-ups once", {
  timeout: 20_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, "Done.");
  const client = await connect(t, "claude", await githubCheckout(t), {
    ...cloud.env,
    CLOUD_ACP_CLAUDE_EFFORT: "ultracode",
    CLOUD_ACP_FIXTURE_ECHO_CLAUDE_ARGS: "1",
  });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "Audit the app");
  await client.prompt(sessionId, "Fix them");
  await client.prompt(sessionId, "Check again");
  assert.deepEqual(await cloud.sent(), ["/effort ultracode", "Fix them", "Check again"]);
  await client.close();
});

test("an attached Claude session keeps its settings until the first pick, which is sent", { timeout: 20_000 }, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, "Done.");
  const client = await connect(t, "claude", cwd, { ...cloud.env, CLOUD_ACP_CLAUDE_EFFORT: "ultracode" });
  const { sessionId } = await client.newSession();
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "haiku" });
  await client.prompt(sessionId, "attach session_Test123");
  await client.prompt(sessionId, "Fix them");
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "sonnet" });
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "high" });
  await client.prompt(sessionId, "Check again");
  assert.deepEqual(await cloud.sent(), ["Fix them", "/model sonnet", "/effort high", "Check again"]);
  await client.close();
});

test("a pick made while a question is open is sent before the answer, and so is going back to the default", { timeout: 20_000 }, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, questionBlock([{ question: "Where?", options: ["Server", "Device"] }]));
  const pick = (value: string) => client.agent.request("session/set_config_option", { sessionId, configId: "model", value });
  const client = await connect(t, "claude", cwd, cloud.env, async () => {
    await pick("sonnet");
    return { action: "accept", content: { q1: "Server" } };
  });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "watch session_Test123");
  await pick("default");
  await client.prompt(sessionId, "Check again");
  assert.deepEqual(await cloud.sent(), [
    "/model sonnet", "Answers to your questions:\n- Where?\n  Server", "/model default", "Check again",
  ]);
  await client.close();
});

test("a session record from 0.6.0 sends the first pick made after the upgrade", { timeout: 20_000 }, async (t) => {
  const cwd = await githubCheckout(t);
  const cloud = await askingSession(await workspace(t), "Done.");
  const sessionId = "11111111-2222-4333-8444-555555555555";
  await mkdir(join(cwd, "state", "claude"), { recursive: true });
  await writeFile(join(cwd, "state", "claude", `${sessionId}.json`), JSON.stringify({
    sessionId, cwd, updatedAt: "2026-12-26T20:00:00.000Z", remoteId: "session_Test123", selectedModel: "opus",
  }));
  const client = await connect(t, "claude", cwd, cloud.env);
  await client.agent.request("session/resume", { sessionId, cwd, mcpServers: [] });
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "sonnet" });
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "ultracode" });
  await client.prompt(sessionId, "Check again");
  assert.deepEqual(await cloud.sent(), ["/model sonnet", "/effort ultracode", "Check again"]);
  await client.close();
});

test("a pick whose command fails is sent again with the next prompt", { timeout: 20_000 }, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, "Done.");
  const client = await connect(t, "claude", cwd, cloud.env);
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "attach session_Test123");
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "sonnet" });
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "max" });
  await cloud.update({ rejects: "/effort max" });
  await assert.rejects(client.prompt(sessionId, "Fix them"), /Rejected \/effort max/);
  await cloud.update({ rejects: undefined });
  await client.prompt(sessionId, "Fix them");
  assert.deepEqual(await cloud.sent(), ["/model sonnet", "/effort max", "Fix them"]);
  await client.close();
});

test("a follow-up waits past the output of its model and effort commands, and keeps a pick made meanwhile", { timeout: 20_000 }, async (t) => {
  const cwd = await githubCheckout(t);
  const cloud = await askingSession(await workspace(t), "Done.");
  const client = await connect(t, "claude", cwd, cloud.env);
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "attach session_Test123");
  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "sonnet" });
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "max" });
  await cloud.update({ busy: true });
  client.text.length = 0;
  const shown = new Promise<void>((resolve) => {
    client.onChunk.add((chunk) => { if (chunk.includes("Set /effort to max")) resolve(); });
  });
  let finished = false;
  const running = client.prompt(sessionId, "Fix them").finally(() => { finished = true; });
  await shown;
  await client.agent.request("session/set_config_option", { sessionId, configId: "thought_level", value: "low" });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(finished, false);

  await cloud.update({
    busy: false,
    entries: [
      ...(await cloud.read()).entries,
      { type: "user", uuid: "late-1", message: { role: "user", content: "Fix them" } },
      { type: "assistant", uuid: "late-2", message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "text", text: "Fixed." }] } },
    ],
  });
  await running;
  assert.match(client.text.join(""), /Fixed\./);
  assert.doesNotMatch(client.text.join(""), /Cloud task:/);
  await client.close();

  const next = await connect(t, "claude", cwd, cloud.env);
  await next.agent.request("session/resume", { sessionId, cwd, mcpServers: [] });
  await next.prompt(sessionId, "Check again");
  assert.deepEqual(await cloud.sent(), ["/model sonnet", "/effort max", "Fix them", "/effort low", "Check again"]);
  await next.close();
});

async function githubCheckout(t: TestContext): Promise<string> {
  const root = await workspace(t);
  const origin = join(root, "origin.git");
  const repo = join(root, "demo-repo");
  const git = (...args: string[]) => execFile("git", args);
  await git("init", "-q", "--bare", "-b", "main", origin);
  await git("init", "-q", "-b", "main", repo);
  await git("-C", repo, "config", "user.email", "test@example.com");
  await git("-C", repo, "config", "user.name", "Test User");
  await git("-C", repo, "config", `url.${origin}.insteadOf`, "https://github.com/example/demo-repo.git");
  await git("-C", repo, "remote", "add", "origin", "https://github.com/example/demo-repo.git");
  await writeFile(join(repo, "README.md"), "# Demo\n", "utf8");
  await git("-C", repo, "add", "README.md");
  await git("-C", repo, "commit", "-q", "-m", "init");
  await git("-C", repo, "push", "-q", "origin", "main");
  return repo;
}

const pixels = Buffer.from("not really a PNG \0\r\n\xff", "latin1");
const image = { data: pixels.toString("base64"), mimeType: "image/png" };
type Client = Awaited<ReturnType<typeof connect>>;
const promptWithImage = (client: Client, sessionId: string, text: string, attached = image) => client.agent.request("session/prompt", {
  sessionId,
  prompt: [{ type: "text", text }, { type: "image", ...attached }],
});

/** A checkout whose origin logs each pushed ref, so a test can tell "removed" from "never pushed". */
async function imageCheckout(t: TestContext) {
  const repo = await githubCheckout(t);
  const origin = join(repo, "..", "origin.git");
  const log = join(repo, "..", "pushed");
  const hook = (script: string) => writeFile(join(origin, "hooks", "post-receive"), `#!/bin/sh\nread old new ref\necho "$ref" >> '${log}'\n${script}\n`, { mode: 0o755 });
  await hook("");
  return {
    repo,
    origin,
    hook,
    pushed: async () => (await readFile(log, "utf8").catch(() => "")).includes("refs/cloud-acp/images/"),
    refs: async () => (await execFile("git", ["-C", origin, "for-each-ref", "--format=%(refname)", "refs/cloud-acp"])).stdout.trim(),
  };
}

test("images in a prompt reach the cloud session encrypted and are removed afterwards", { timeout: 20_000 }, async (t) => {
  const { repo, origin, refs } = await imageCheckout(t);
  const git = async (...args: string[]) => (await execFile("git", ["-C", repo, ...args])).stdout;
  await writeFile(join(repo, "staged.txt"), "mine\n", "utf8");
  await git("add", "staged.txt");

  const shared = await shareImages(repo, [image, image]);
  assert.equal(await git("status", "--porcelain"), "A  staged.txt\n");
  assert.equal(await refs(), shared.ref);
  const commit = (await git("ls-remote", "origin", shared.ref)).split("\t")[0];
  assert.doesNotMatch(await git("show", `${commit}:0`), /not really/);
  const command = shared.note.match(/`([^`]+)`/)![1];
  assert.ok(command.includes(`git show ${commit}:0 `) && command.includes(`git show ${commit}:1 `), command);
  assert.doesNotMatch(command, /FETCH_HEAD/);

  const paths = shared.note.match(/then open (\S+), (\S+) with/)!.slice(1);
  const files = paths.flatMap((path) => [path, `${path}.enc`]);
  const clean = () => Promise.all(files.map((path) => rm(path, { force: true })));
  t.after(clean);
  const cloudClone = async (name: string): Promise<string> => {
    const clone = join(repo, "..", name);
    await execFile("git", ["clone", "-q", `file://${origin}`, clone]);
    return clone;
  };
  await execFile("sh", ["-c", command], { cwd: await cloudClone("vm") });
  for (const path of paths) assert.deepEqual(await readFile(path), pixels);

  await clean();
  await git("push", "-q", "-f", "origin", `HEAD:${shared.ref}`);
  await assert.rejects(execFile("sh", ["-c", command], { cwd: await cloudClone("tampered") }));
  await assert.rejects(stat(paths[0]), /ENOENT/);
  await shared.remove();
  assert.equal(await refs(), "");

  const inside = join(repo, "packages", "app");
  await mkdir(inside, { recursive: true });
  for (const cwd of [repo, inside]) {
    const cloud = await askingSession(await workspace(t), "Done.", ["A cat."]);
    const client = await connect(t, "claude", cwd, cloud.env);
    const { sessionId } = await client.newSession();
    await client.prompt(sessionId, "watch session_Test123");
    await promptWithImage(client, sessionId, "What is this?");
    assert.match((await cloud.sent())[0], /^What is this\?\n\n\(The user attached an image\. Before you answer, run `git fetch /);
    assert.match(client.text.join(""), /A cat\./);
    assert.doesNotMatch(client.text.join(""), /stay encrypted/);
    assert.equal(await refs(), "");
    await client.close();
  }
});

test("a launch sends its images after the local checks and removes them when it fails", { timeout: 20_000, skip: !hasPtyLaunch }, async (t) => {
  const { repo, pushed, refs } = await imageCheckout(t);
  const cloud = await askingSession(await workspace(t), "A cat.");
  const client = await connect(t, "claude", repo, { ...cloud.env, CLOUD_ACP_ALLOW_NO_REPO: "", CLOUD_ACP_FIXTURE_ECHO_CLAUDE_ARGS: "1" });
  const failed = await client.newSession();
  await assert.rejects(promptWithImage(client, failed.sessionId, "Untrusted workspace"), /requires workspace trust/);
  assert.equal(await pushed(), true);
  assert.equal(await refs(), "");

  const { sessionId } = await client.newSession();
  await promptWithImage(client, sessionId, "");
  assert.match(client.text.join(""), /Started a Claude Cloud session[\s\S]*A cat\./);
  assert.equal(await refs(), "");
  await client.close();

  const outside = await connect(t, "claude", join(repo, ".."));
  const { sessionId: outsideId } = await outside.newSession();
  await assert.rejects(promptWithImage(outside, outsideId, "What is this?"), /is not a GitHub checkout/);
  await outside.close();
});

test("images stay on origin while the turn has not settled, and the client learns how to delete them", { timeout: 20_000 }, async (t) => {
  for (const held of [true, false]) {
    const { repo, refs } = await imageCheckout(t);
    const cloud = await askingSession(await workspace(t), "Done.");
    const client = await connect(t, "claude", repo, { ...cloud.env, CLOUD_ACP_WAIT_REPLY: held ? "" : "0" });
    const { sessionId } = await client.newSession();
    await client.prompt(sessionId, "attach session_Test123 --unattended");
    if (held) await cloud.update({ busy: true, session: { ...(await cloud.read()).session, status: "requires_action", worker_status: "requires_action" } });
    await promptWithImage(client, sessionId, "What is this?");
    const ref = await refs();
    assert.match(ref, /^refs\/cloud-acp\/images\/\w+$/);
    const text = client.text.join("");
    assert.match(text, held ? /Not finished: the cloud session is held/ : /Follow-up queued/);
    assert.ok(text.includes(`git push origin --delete ${ref}`), text);
    await client.close();
  }
});

test("Stop removes images that are still being pushed and keeps delivered ones", { timeout: 20_000 }, async (t) => {
  const { repo, hook, refs } = await imageCheckout(t);
  const cloud = await askingSession(await workspace(t), "Done.");
  const client = await connect(t, "claude", repo, cloud.env);
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "attach session_Test123");
  const waitFor = async (ready: () => Promise<boolean>) => {
    while (!(await ready())) await new Promise((resolve) => setTimeout(resolve, 25));
  };

  await hook('case "$old" in *[!0]*) ;; *) sleep 2 ;; esac');
  const pushing = promptWithImage(client, sessionId, "What is this?");
  await waitFor(async () => Boolean(await refs()));
  await client.cancel(sessionId);
  assert.deepEqual(await pushing, { stopReason: "cancelled" });
  assert.equal(await refs(), "");
  assert.deepEqual(await cloud.sent(), []);

  await hook("");
  await cloud.update({ busy: true });
  const watching = promptWithImage(client, sessionId, "What is this?");
  await waitFor(async () => (await cloud.sent()).length > 0);
  // The command still has to report that it sent the message.
  await new Promise((resolve) => setTimeout(resolve, 500));
  await client.cancel(sessionId);
  assert.deepEqual(await watching, { stopReason: "cancelled" });
  assert.ok(client.text.join("").includes(`git push origin --delete ${await refs()}`));
  assert.notEqual(await refs(), "");
  await client.close();
});

test("a follow-up that fails before delivery leaves no images on origin", { timeout: 20_000 }, async (t) => {
  const { repo, origin, pushed, refs } = await imageCheckout(t);
  const root = await workspace(t);
  const cloud = await askingSession(root, "Done.");
  const claude = join(root, "claude");
  await writeFile(claude, `#!/bin/sh\n[ "$2" = "--cloud" ] && [ -e '${root}/signed-out' ] && { echo 'Please run /login' >&2; exit 1; }\nexec '${fixture}' "$@"\n`, { mode: 0o755 });
  const client = await connect(t, "claude", repo, { ...cloud.env, CLOUD_ACP_CLAUDE_BIN: claude });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "attach session_Test123");

  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "sonnet" });
  await cloud.update({ rejects: "/model sonnet" });
  await assert.rejects(promptWithImage(client, sessionId, "What is this?"), /Rejected \/model sonnet/);
  assert.equal(await pushed(), false);

  await client.agent.request("session/set_config_option", { sessionId, configId: "model", value: "opus" });
  await cloud.update({ rejects: undefined });
  await client.prompt(sessionId, "Use opus");
  await writeFile(join(root, "signed-out"), "");
  await assert.rejects(promptWithImage(client, sessionId, "What is this?"), /Please run \/login/);
  assert.equal(await pushed(), true);
  assert.equal(await refs(), "");

  await writeFile(join(origin, "hooks", "update"), "#!/bin/sh\ncase \"$3\" in *[!0]*) ;; *) exit 1 ;; esac\n", { mode: 0o755 });
  await assert.rejects(promptWithImage(client, sessionId, "What is this?"), /Please run \/login/);
  const text = client.text.join("");
  assert.ok(text.includes(`could not be removed from \`origin\``) && text.includes(`git push origin --delete ${await refs()}`), text);

  await writeFile(join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'No hidden refs here' >&2\nexit 1\n", { mode: 0o755 });
  await assert.rejects(promptWithImage(client, sessionId, "What is this?"), (error: Error) => {
    assert.match(error.message, /could not be pushed to `origin` \(remote: No hidden refs here\)\. Check that you can push/);
    assert.doesNotMatch(error.message, /Command failed|cloud-acp-images-/);
    return true;
  });
  await client.close();
});

test("images are refused before a push for another repository, a command or unusable data", { timeout: 20_000 }, async (t) => {
  const { repo, pushed } = await imageCheckout(t);
  const cloud = await askingSession(await workspace(t), "Done.");
  const client = await connect(t, "claude", repo, cloud.env);
  const { sessionId } = await client.newSession();
  for (const command of ["watch session_Test123", "attach https://claude.ai/code/session_Test123"]) {
    await assert.rejects(promptWithImage(client, sessionId, command), /Images cannot be attached to the command/);
  }
  await client.prompt(sessionId, "attach session_Test123");
  for (const command of ["/watch", "watch 5", "/sync", "/compact", "/review the diff"]) {
    await assert.rejects(promptWithImage(client, sessionId, command), /Images cannot be attached to the command/, command);
  }

  const megabytes = (count: number) => ({ data: Buffer.alloc(count * 1024 * 1024).toString("base64"), mimeType: "image/png" });
  for (const [attached, error] of [
    [[{ ...image, mimeType: "image/svg+xml" }], /has the type image\/svg\+xml\. Only PNG, JPEG, GIF and WebP/],
    [[{ ...image, data: "" }], /is empty/],
    [[image, { ...image, data: "data:image/png;base64,AAAA" }], /Attached image 2 is not valid base64/],
    [[megabytes(11)], /larger than 10 MB/],
    [[megabytes(9), megabytes(9), megabytes(9)], /larger than 20 MB together/],
    [Array.from({ length: 11 }, () => image), /at most 10 images/],
  ] as const) await assert.rejects(shareImages(repo, [...attached]), error);
  await assert.rejects(promptWithImage(client, sessionId, "What is this?", { ...image, mimeType: "image/svg+xml" }), /has the type image\/svg\+xml/);

  await execFile("git", ["-C", repo, "remote", "set-url", "origin", "https://github.com/example/other.git"]);
  await assert.rejects(promptWithImage(client, sessionId, "What is this?"), /works on example\/demo-repo, but `origin` in \S+ is example\/other/);
  assert.equal(await pushed(), false);
  assert.deepEqual(await cloud.sent(), []);

  await execFile("git", ["-C", repo, "remote", "set-url", "origin", "https://github.com/example/demo-repo.git"]);
  await promptWithImage(client, sessionId, "/tmp/shot.png shows the bug");
  assert.match((await cloud.sent())[0], /^\/tmp\/shot\.png shows the bug\n\n\(The user attached an image/);
  await client.close();
});

test("Claude launch retries when the create call times out", {
  timeout: 20_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const cwd = await workspace(t);
  const log = join(cwd, "launches");
  const client = await connect(t, "claude", cwd, {
    CLOUD_ACP_FIXTURE_LAUNCH_LOG: log,
    CLOUD_ACP_FIXTURE_LAUNCH_TIMEOUTS: "2",
  });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "First Claude prompt");
  assert.equal(await readFile(log, "utf8"), "launch\nlaunch\nlaunch\n");
  assert.deepEqual(client.text, [
    "*Claude Cloud did not answer in time. Retrying the launch.*\n\n",
    "Started a Claude Cloud session. https://claude.ai/code/session_Test123",
  ]);
  await client.close();
});

for (const pushes of [false, true]) test(`Claude launch adopts a session created before the call timed out and reports ${pushes ? "its pushed branch" : "that nothing was pushed"}`, {
  timeout: 20_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const repo = await githubCheckout(t);
  const root = join(repo, "..");
  const log = join(root, "launches");
  const client = await connect(t, "claude", repo, {
    CLOUD_ACP_STATE_DIR: join(root, "state"),
    CLOUD_ACP_ALLOW_NO_REPO: "",
    CLOUD_ACP_AUTO_BRANCH: "1",
    CLOUD_ACP_POLL_MS: "50",
    CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
    CLOUD_ACP_FIXTURE_RPC_STATE_FILE: join(root, "rpc.json"),
    CLOUD_ACP_FIXTURE_LAUNCH_LOG: log,
    CLOUD_ACP_FIXTURE_LAUNCH_TIMEOUTS: "1",
    CLOUD_ACP_FIXTURE_LAUNCH_ACCEPTED: "1",
    CLOUD_ACP_FIXTURE_LAUNCH_PUSHES: pushes ? "1" : "",
  });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "First Claude prompt");
  assert.equal(await readFile(log, "utf8"), "launch\n");
  assert.match(client.text.join(""), /Started a Claude Cloud session\. https:\/\/claude\.ai\/code\/session_Test123 · Branch: `claude\/acp-/);
  assert.match(client.text.join(""), /Late session finished\./);
  assert.match(client.text.join(""), pushes ? /Cloud session finished on `claude\/acp-/ : /Cloud session finished and pushed no commits/);
  await client.close();
});

test("Claude refuses to launch outside a GitHub checkout and names the ones inside", {
  timeout: 10_000,
}, async (t) => {
  const repo = await githubCheckout(t);
  const root = join(repo, "..");
  const refused = await connect(t, "claude", root, { CLOUD_ACP_ALLOW_NO_REPO: "" });
  const { sessionId } = await refused.newSession();
  await assert.rejects(
    refused.prompt(sessionId, "First Claude prompt"),
    /not a GitHub checkout.*Checkouts inside it: demo-repo \(example\/demo-repo\)/,
  );
  await refused.close();
});

test("Claude launches from a folder inside a GitHub checkout", {
  timeout: 10_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const inside = join(await githubCheckout(t), "packages", "app");
  await mkdir(inside, { recursive: true });
  const cloud = await askingSession(await workspace(t), "Finished.");
  const client = await connect(t, "claude", inside, { ...cloud.env, CLOUD_ACP_ALLOW_NO_REPO: "" });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "First Claude prompt");
  assert.match(client.text.join(""), /Started a Claude Cloud session[\s\S]*Finished\./);
  await client.close();
});

test("a held request ends an unattended turn and leaves an attached one watching", {
  timeout: 20_000,
}, async (t) => {
  const cwd = await workspace(t);
  const stateFile = join(cwd, "rpc.json");
  const heldSession = {
    id: "session_Test123",
    title: "Held",
    status: "requires_action",
    lifecycle_status: "active",
    worker_status: "requires_action",
    environment_kind: "anthropic_cloud",
    repository: { owner: "example", name: "demo-repo" },
    branch: "claude/held",
    updated_at: "2026-12-26T20:00:00.000Z",
    summary: { needs_action: "Approve or deny Bash" },
  };
  await writeFile(stateFile, JSON.stringify({
    session: heldSession,
    entries: [
      { type: "user", uuid: "h1", message: { role: "user", content: "Clean the build" } },
      { type: "assistant", uuid: "h2", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "tool_use", id: "toolu_h", name: "Bash", input: { command: "rm -rf build" } }] } },
    ],
  }), "utf8");
  const client = await connect(t, "claude", cwd, {
    CLOUD_ACP_POLL_MS: "50",
    CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
    CLOUD_ACP_FIXTURE_RPC_STATE_FILE: stateFile,
  });

  const unattended = await client.newSession();
  assert.deepEqual(
    await client.prompt(unattended.sessionId, "watch session_Test123 --unattended"),
    { stopReason: "end_turn" },
  );
  const text = client.text.join("");
  assert.match(text, /Not finished: the cloud session is held on a request for Bash/);
  assert.match(text, /rm -rf build/);
  assert.match(text, /https:\/\/claude\.ai\/code\/session_Test123/);

  client.text.length = 0;
  const attached = await client.newSession();
  const watching = client.prompt(attached.sessionId, "watch session_Test123");
  await new Promise<void>((resolve) => {
    client.onChunk.add((chunk) => { if (chunk.includes("waiting for approval or input (Bash)")) resolve(); });
  });
  await client.cancel(attached.sessionId);
  assert.deepEqual(await watching, { stopReason: "cancelled" });
  assert.doesNotMatch(client.text.join(""), /Not finished/);
  await client.close();
});

const questionBlock = (questions: unknown): string => "```question\n" + JSON.stringify({ questions }) + "\n```";

async function askingSession(cwd: string, message: string, replies: string[] = []) {
  const stateFile = join(cwd, "rpc.json");
  await writeFile(stateFile, JSON.stringify({
    session: {
      id: "session_Test123",
      title: "Asking",
      status: "idle",
      lifecycle_status: "active",
      worker_status: "idle",
      environment_kind: "anthropic_cloud",
      repository: { owner: "example", name: "demo-repo" },
      branch: "claude/asking",
      updated_at: "2026-12-26T20:00:00.000Z",
    },
    entries: [
      { type: "user", uuid: "q1", message: { role: "user", content: "Add drafts" } },
      { type: "assistant", uuid: "q2", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: message }] } },
    ],
    replies,
  }), "utf8");
  const read = async () => JSON.parse(await readFile(stateFile, "utf8")) as { session: object; entries: unknown[]; sent?: string[] };
  return {
    env: {
      CLOUD_ACP_POLL_MS: "50",
      CLOUD_ACP_FIXTURE_CLOUD_RPC: "1",
      CLOUD_ACP_FIXTURE_RPC_STATE_FILE: stateFile,
    },
    read,
    update: async (patch: Record<string, unknown>) => {
      await writeFile(`${stateFile}.next`, JSON.stringify({ ...await read(), ...patch }), "utf8");
      await rename(`${stateFile}.next`, stateFile);
    },
    sent: async () => (await read()).sent ?? [],
  };
}

test("a cloud session's questions open as forms and the answers continue it in one turn", {
  timeout: 30_000,
}, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, "Pushed the editor.\n\n" + questionBlock([
    { header: "Storage", question: "Where should drafts live?", options: [{ label: "Server", description: "Syncs" }, { label: "Device" }] },
    { header: "Kinds", question: "Which kinds?", multiSelect: true, options: [{ label: "Notes" }, { label: "Mail" }, { label: "Tasks" }] },
    { header: "Limit", question: "How many?", options: ["10", "20"] },
    { question: "What name?" },
  ]), [
    "The plan: move drafts.\n\n" + questionBlock([{ header: "Plan", question: "Go ahead?", options: ["Yes", "Change it"] }]),
    "Shipped it.",
  ]);
  const forms: acp.CreateElicitationRequest[] = [];
  const answers = [
    { q1: "Server", q2: ["Notes", "Mail"], q3__other: "15" },
    { q1: "Yes" },
  ];
  const client = await connect(t, "claude", cwd, cloud.env, (request) => {
    forms.push(request);
    return { action: "accept", content: answers[forms.length - 1] };
  });
  const { sessionId } = await client.newSession();
  assert.deepEqual(await client.prompt(sessionId, "watch session_Test123"), { stopReason: "end_turn" });

  assert.equal(forms.length, 2);
  assert.deepEqual((forms[0] as { requestedSchema: unknown }).requestedSchema, {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Storage",
        description: "Where should drafts live?",
        oneOf: [{ const: "Server", title: "Server", description: "Syncs" }, { const: "Device", title: "Device" }],
      },
      q1__other: { type: "string", title: "Other", description: "Your own answer" },
      q2: {
        type: "array",
        title: "Kinds",
        description: "Which kinds?",
        items: { anyOf: [{ const: "Notes", title: "Notes" }, { const: "Mail", title: "Mail" }, { const: "Tasks", title: "Tasks" }] },
      },
      q3: { type: "string", title: "Limit", description: "How many?", oneOf: [{ const: "10", title: "10" }, { const: "20", title: "20" }] },
      q3__other: { type: "string", title: "Other", description: "Your own answer" },
      q4: { type: "string", title: "Question 4", description: "What name?" },
    },
  });
  assert.deepEqual(await cloud.sent(), [
    "Answers to your questions:\n" +
      "- Where should drafts live?\n  Server\n" +
      "- Which kinds?\n  Notes, Mail\n" +
      "- How many?\n  15\n" +
      "- What name?\n  No answer. Choose yourself and say what you chose.",
    "Answers to your questions:\n- Go ahead?\n  Yes",
  ]);
  const text = client.text.join("");
  assert.match(text, /\*\*Where should drafts live\?\*\*\n- Server: Syncs\n- Device/);
  assert.match(text, /The plan: move drafts\.[\s\S]*Shipped it\./);
  assert.doesNotMatch(text, /```question|waiting for this answer/);
  await client.close();
});

test("an unanswered question ends the turn and a plain reply continues the session", {
  timeout: 30_000,
}, async (t) => {
  const question = questionBlock([{ question: "Where should drafts live?", options: ["Server", "Device"] }]);
  const cases: Array<[string, AnswerForm | undefined]> = [
    ["dismissed", () => ({ action: "cancel" })],
    ["failed", () => { throw new Error("The form broke"); }],
    ["unsupported", undefined],
  ];
  for (const [name, answerForm] of cases) {
    const cwd = await workspace(t);
    const cloud = await askingSession(cwd, question, ["Stored on the server."]);
    const client = await connect(t, "claude", cwd, cloud.env, answerForm);
    const { sessionId } = await client.newSession();
    await client.prompt(sessionId, "watch session_Test123");
    assert.match(client.text.join(""), /Where should drafts live[\s\S]*waiting for this answer\. Reply here/, name);
    assert.deepEqual(await cloud.sent(), [], name);

    await client.prompt(sessionId, "On the server");
    assert.deepEqual(await cloud.sent(), ["On the server"], name);
    await client.close();
  }
});

test("Stop cancels a turn that is waiting on a question", { timeout: 20_000 }, async (t) => {
  const cwd = await workspace(t);
  const cloud = await askingSession(cwd, questionBlock([{ question: "Where?" }]));
  let opened = (): void => {};
  const open = new Promise<void>((resolve) => { opened = resolve; });
  const client = await connect(t, "claude", cwd, cloud.env, () => {
    opened();
    return new Promise(() => {});
  });
  const { sessionId } = await client.newSession();
  const running = client.prompt(sessionId, "watch session_Test123");
  await open;
  await client.cancel(sessionId);
  assert.deepEqual(await running, { stopReason: "cancelled" });
  assert.deepEqual(await cloud.sent(), []);
  await client.close();
});

test("Claude reports an untrusted workspace before creating a session", {
  timeout: 10_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const cwd = await workspace(t);
  const client = await connect(t, "claude", cwd);
  const { sessionId } = await client.newSession();
  await assert.rejects(client.prompt(sessionId, "Untrusted workspace"), /Claude Code requires workspace trust/);
  assert.deepEqual(await client.agent.request("session/list", { cwd }), { sessions: [] });
  await client.close();
});

test("trust prompt detection survives cursor positioning and ignores the session name", () => {
  for (const prompt of [
    "Trust\x1b[7Gthis\x1b[12Gfolder?",
    "Trust\x1b[1Cthis\x1b[Crepository?",
    "\x1b[1mQuick\x1b[8Gsafety\x1b[15Gcheck:\x1b[0m",
    "1.\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder",
    "Do you trust the files\r\nin this folder?",
  ]) assert.ok(showsTrustPrompt(prompt), JSON.stringify(prompt));
  assert.equal(readableTerminalText("Trust\x1b[7Gthis\x1b[12Gfolder?"), "Trust this folder?");

  const name = "Fix the Trust this folder prompt";
  assert.equal(showsTrustPrompt(`Created cloud session: ${name}`, name), false);
  assert.ok(showsTrustPrompt(`${name}\r\nQuick safety check`, name));
});

test("saving workspace trust keeps the file's mode, its symlink and other projects", async (t) => {
  const root = await workspace(t);
  const config = join(root, "config");
  await mkdir(config);
  const target = join(root, "dotfile.json");
  await writeFile(target, JSON.stringify({ projects: { "/other": { a: 1 } } }));
  await chmod(target, 0o640);
  await symlink(target, join(config, ".claude.json"));
  await saveWorkspaceTrust({ display: "/repo", paths: ["/repo", "/tree"] }, { CLAUDE_CONFIG_DIR: config });
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), {
    projects: { "/other": { a: 1 }, "/repo": { hasTrustDialogAccepted: true }, "/tree": { hasTrustDialogAccepted: true } },
  });
  assert.equal((await stat(target)).mode & 0o777, 0o640);
  assert.equal(await realpath(join(config, ".claude.json")), await realpath(target));

  const fresh = join(root, "fresh");
  await saveWorkspaceTrust({ display: "/repo", paths: ["/repo"] }, { CLAUDE_CONFIG_DIR: fresh });
  assert.equal((await stat(join(fresh, ".claude.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(fresh), [".claude.json"]);

  for (const invalid of ["[]", "null", "", '{"projects":[]}', '{"projects":{"/repo":"x"}}']) {
    await writeFile(target, invalid);
    await assert.rejects(
      saveWorkspaceTrust({ display: "/repo", paths: ["/repo"] }, { CLAUDE_CONFIG_DIR: config }),
      /left unchanged.*Run `claude` in \/repo once/,
    );
    assert.equal(await readFile(target, "utf8"), invalid);
  }
});

test("trust covers the folder itself outside git", async (t) => {
  const folder = await realpath(await workspace(t));
  assert.deepEqual(await resolveTrustFolders(folder), { display: folder, paths: [folder] });
});

async function untrustedWorktree(t: TestContext, config: string | undefined, env: NodeJS.ProcessEnv = {}) {
  const repo = await realpath(await githubCheckout(t));
  const root = join(repo, "..");
  const worktree = join(root, "linked");
  await execFile("git", ["-C", repo, "worktree", "add", "-q", "-b", "linked", worktree]);
  const configDir = join(root, "config");
  const configFile = join(configDir, ".claude.json");
  const log = join(root, "prompts");
  await mkdir(configDir);
  if (config !== undefined) await writeFile(configFile, config);
  return {
    repo,
    worktree,
    configFile,
    /** Process IDs of the launches that stopped at the trust prompt. */
    prompts: async () => (await readFile(log, "utf8")).trim().split("\n").map(Number),
    env: {
      CLOUD_ACP_STATE_DIR: join(root, "state"),
      CLOUD_ACP_ALLOW_NO_REPO: "",
      CLOUD_ACP_WAIT_REPLY: "0",
      CLAUDE_CONFIG_DIR: configDir,
      CLOUD_ACP_FIXTURE_TRUST: "config",
      CLOUD_ACP_FIXTURE_TRUST_LOG: log,
      ...env,
    },
  };
}

const choose = (optionId: string): acp.RequestPermissionResponse => ({ outcome: { outcome: "selected", optionId } });

async function assertStopped(pids: number[]): Promise<void> {
  for (const pid of pids) {
    for (let tries = 0; ; tries += 1) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      assert.ok(tries < 40, `Launch ${pid} is still running`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

test("approving the trust card records the checkout and its worktree, then launches", {
  timeout: 30_000,
  skip: !hasPtyLaunch,
}, async (t) => {
  const setup = await untrustedWorktree(t, undefined, { CLOUD_ACP_AUTO_BRANCH: "1" });
  await writeFile(setup.configFile, JSON.stringify({
    numStartups: 7,
    projects: { "/other": { hasTrustDialogAccepted: false }, [setup.repo]: { allowedTools: ["Bash"], hasTrustDialogAccepted: false } },
  }));
  const requests: acp.RequestPermissionRequest[] = [];
  const client = await connect(t, "claude", setup.worktree, setup.env, undefined, (request) => {
    requests.push(request);
    return choose("trust_folder");
  });
  const { sessionId } = await client.newSession();
  await client.prompt(sessionId, "First Claude prompt");

  assert.match(client.text.join(""), /Started a Claude Cloud session\. https:\/\/claude\.ai\/code\/session_Test123/);
  assert.deepEqual(JSON.parse(await readFile(setup.configFile, "utf8")), {
    numStartups: 7,
    projects: {
      "/other": { hasTrustDialogAccepted: false },
      [setup.repo]: { allowedTools: ["Bash"], hasTrustDialogAccepted: true },
      [setup.worktree]: { hasTrustDialogAccepted: true },
    },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolCall.title, `Trust folder in Claude Code: ${setup.repo}`);
  assert.equal((requests[0].toolCall.rawInput as { folder: string }).folder, setup.repo);
  assert.deepEqual(requests[0].options.map(({ optionId, kind }) => [optionId, kind]), [["trust_folder", "allow_always"], ["cancel", "reject_once"]]);
  assert.deepEqual(client.toolUpdates.map((update) => "status" in update && update.status), ["pending", "completed"]);
  const pids = await setup.prompts();
  assert.equal(pids.length, 1);
  await assertStopped(pids);
  await client.close();
});

const actionable = /Claude Code requires workspace trust for \S*demo-repo\. Run `claude` in that folder once/;
const existing = '{"numStartups": 7}';
const untrustedFailures: Record<string, {
  answer?: AnswerPermission;
  config?: string;
  env?: NodeJS.ProcessEnv;
  error: RegExp;
  launches: number;
  saved?: boolean;
}> = {
  "choosing Cancel": { answer: () => choose("cancel"), error: actionable, launches: 1 },
  "dismissing the card": { answer: () => ({ outcome: { outcome: "cancelled" } }), error: actionable, launches: 1 },
  "a client without approval cards": { error: actionable, launches: 1 },
  "a corrupt config": {
    answer: () => choose("trust_folder"),
    config: "{ not json",
    error: /is not valid JSON and was left unchanged\. Run `claude` in \S*demo-repo once/,
    launches: 1,
  },
  "a trust prompt that returns after approval": {
    answer: () => choose("trust_folder"),
    env: { CLOUD_ACP_FIXTURE_TRUST: "never" },
    error: actionable,
    launches: 2,
    saved: true,
  },
};

test("an untrusted launch fails at once unless the user approves and Claude Code accepts it", {
  timeout: 60_000,
  skip: !hasPtyLaunch,
  concurrency: true,
}, async (t) => {
  await Promise.all(Object.entries(untrustedFailures).map(([name, options]) => t.test(name, async (t) => {
    const config = options.config ?? existing;
    const setup = await untrustedWorktree(t, config, options.env);
    let asked = 0;
    const { answer } = options;
    const client = await connect(t, "claude", setup.worktree, setup.env, undefined, answer && ((request) => {
      asked += 1;
      return answer(request);
    }));
    const { sessionId } = await client.newSession();
    await assert.rejects(client.prompt(sessionId, "First Claude prompt"), options.error);

    assert.equal(asked, answer ? 1 : 0);
    if (!options.saved) assert.equal(await readFile(setup.configFile, "utf8"), config);
    assert.deepEqual(client.toolUpdates.map((update) => "status" in update && update.status), ["pending", options.saved ? "completed" : "failed"]);
    const pids = await setup.prompts();
    assert.equal(pids.length, options.launches);
    await assertStopped(pids);
    await client.close();
  })));
});

test("Stop cancels a launch that is waiting for trust", { timeout: 30_000, skip: !hasPtyLaunch }, async (t) => {
  const setup = await untrustedWorktree(t, existing);
  let opened = (): void => {};
  const open = new Promise<void>((resolve) => { opened = resolve; });
  const client = await connect(t, "claude", setup.worktree, setup.env, undefined, () => {
    opened();
    return new Promise(() => {});
  });
  const { sessionId } = await client.newSession();
  const running = client.prompt(sessionId, "First Claude prompt");
  await open;
  await client.cancel(sessionId);
  assert.deepEqual(await running, { stopReason: "cancelled" });
  assert.equal(await readFile(setup.configFile, "utf8"), existing);
  await client.close();
});

test("initialize advertises ACP Terminal Auth when supported and --login delegates to the CLI", {
  timeout: 10_000,
}, async (t) => {
  const pkgVersion = (JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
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

    const initLine = new Promise<{ result?: { agentInfo?: { version?: string }; authMethods?: Array<{ id: string; type?: string; args?: string[]; _meta?: Record<string, unknown> }> } }>((resolve, reject) => {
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

    assert.equal(response.result?.agentInfo?.version, pkgVersion);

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
