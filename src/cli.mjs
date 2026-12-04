#!/usr/bin/env node

import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { providers } from "./providers.mjs";
import { Sessions } from "./sessions.mjs";

const version = "0.1.0";
const usage = "Usage: cloud-acp <codex|claude>";
const [provider, ...args] = process.argv.slice(2);

if (provider === "--help") {
  console.log(usage);
} else if (provider === "--version") {
  console.log(version);
} else if (Object.hasOwn(providers, provider) && args.length === 0) {
  await serve(provider);
} else {
  console.error(usage);
  process.exitCode = 2;
}

async function serve(provider) {
  const root = process.env.CLOUD_ACP_STATE_DIR || join(homedir(), ".cloud-acp");
  const sessions = new Sessions(join(root, provider));
  const active = new Map();

  function validateWorkspace({ cwd, mcpServers }) {
    if (!isAbsolute(cwd)) throw acp.RequestError.invalidParams(undefined, "Expected an absolute workspace path");
    if (mcpServers?.length) {
      throw acp.RequestError.invalidParams(undefined, "Cloud sessions cannot use MCP servers supplied by the ACP client");
    }
    return resolve(cwd);
  }

  async function getSession(sessionId) {
    const session = await sessions.get(sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(sessionId);
    return session;
  }

  const agent = acp.agent({ name: "cloud-acp", version })
    .onRequest("initialize", () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: "cloud-acp", title: provider === "codex" ? "Codex Cloud" : "Claude Cloud", version },
      agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
      authMethods: [],
    }))
    .onRequest("session/new", async ({ params }) => {
      const { sessionId } = await sessions.create(validateWorkspace(params));
      return { sessionId };
    })
    .onRequest("session/list", async ({ params }) => {
      const cwd = params.cwd ? validateWorkspace(params) : undefined;
      return { sessions: await sessions.list(cwd) };
    })
    .onRequest("session/resume", async ({ params }) => {
      const cwd = validateWorkspace(params);
      const session = await getSession(params.sessionId);
      if (cwd !== session.cwd) throw acp.RequestError.invalidParams(undefined, "Session belongs to a different workspace");
      return {};
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const { sessionId, prompt } = params;
      if (active.has(sessionId)) {
        throw acp.RequestError.invalidParams(undefined, "This session already has a prompt in progress");
      }
      if (prompt.some((block) => block.type !== "text")) {
        throw acp.RequestError.invalidParams(undefined, "Cloud ACP accepts text prompts only");
      }
      const text = prompt.map((block) => block.text).join("\n");
      if (!text.trim()) throw acp.RequestError.invalidParams(undefined, "Expected a non-empty prompt");

      const controller = new AbortController();
      active.set(sessionId, controller);
      try {
        const session = await getSession(sessionId);
        const emit = (text) => client.notify(acp.methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
        await providers[provider]({
          cwd: session.cwd,
          remoteId: session.remoteId,
          signal: controller.signal,
          prompt: text,
          emit,
          remember: async (remoteId) => {
            if (session.remoteId === remoteId) return;
            if (session.remoteId) throw new Error("Provider returned a different ID for the resumed session");
            session.remoteId = remoteId;
            session.title = `${basename(session.cwd)} / ${remoteId.slice(-8)}`;
            session.updatedAt = new Date().toISOString();
            await sessions.save(session);
          },
        }, process.env);
        session.updatedAt = new Date().toISOString();
        await sessions.save(session);
        return { stopReason: "end_turn" };
      } catch (error) {
        if (controller.signal.aborted) return { stopReason: "cancelled" };
        if (error instanceof acp.RequestError) throw error;
        throw acp.RequestError.internalError(undefined, error.message);
      } finally {
        active.delete(sessionId);
      }
    })
    .onNotification("session/cancel", ({ params }) => {
      active.get(params.sessionId)?.abort();
    });

  const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  const connection = agent.connect(stream);
  const disconnect = () => {
    for (const controller of active.values()) controller.abort();
  };
  connection.signal.addEventListener("abort", disconnect, { once: true });
  await connection.closed;
}
