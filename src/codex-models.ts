import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { NamedOption } from "./providers/types.js";
import { parseJson } from "./providers/utils.js";

export interface CodexEffort {
  value: string;
  name: string;
  description: string;
}

export interface CodexModel extends NamedOption {
  efforts: CodexEffort[];
}

const LIST_TIMEOUT_MS = 5_000;
const KILL_DELAY_MS = 5_000;
const CACHE_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 60_000;
const cache = new Map<string, { expiresAt: number; models: Promise<CodexModel[]> }>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function parseEffort(raw: unknown): CodexEffort | null {
  const value = isRecord(raw) ? text(raw.reasoningEffort) : "";
  if (!isRecord(raw) || !value) return null;
  const name = value === "xhigh" ? "Extra High" : value[0].toUpperCase() + value.slice(1);
  return { value, name, description: text(raw.description) || `${name} reasoning effort` };
}

function parseModel(raw: unknown): CodexModel | null {
  if (!isRecord(raw) || raw.hidden === true) return null;
  const id = text(raw.model) || text(raw.id);
  if (!id) return null;
  const efforts = Array.isArray(raw.supportedReasoningEfforts) ? raw.supportedReasoningEfforts : [];
  return {
    id,
    name: text(raw.displayName) || id,
    description: text(raw.description) || "Codex model",
    efforts: efforts.map(parseEffort).filter((effort): effort is CodexEffort => effort !== null),
  };
}

/** Asks the local CLI through `model/list`, the app-server request Codex's own clients use for their pickers. */
function requestCodexModels(binary: string, env: NodeJS.ProcessEnv): Promise<CodexModel[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
    const models: CodexModel[] = [];
    let requestId = 0;
    let killTimer: NodeJS.Timeout | undefined;
    const forceKill = (): void => void child.kill("SIGKILL");
    const finish = (error?: Error): void => {
      if (killTimer) return;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      child.unref();
      killTimer = setTimeout(forceKill, KILL_DELAY_MS).unref();
      if (error) reject(error);
      else resolve(models);
    };
    const timer = setTimeout(() => finish(new Error("Codex did not list its models in time")), LIST_TIMEOUT_MS);
    const send = (message: Record<string, unknown>): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const request = (method: string, params: Record<string, unknown>): void => send({ id: ++requestId, method, params });

    child.once("error", finish);
    child.once("close", () => {
      finish(new Error("Codex exited before listing its models"));
      clearTimeout(killTimer);
      process.off("exit", forceKill);
    });
    // The kill timer does not keep this process alive, so a child that ignores SIGTERM could outlive it.
    process.once("exit", forceKill);
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      const message = parseJson(line);
      if (!message || message.method !== undefined || message.id !== requestId) return;
      if (!isRecord(message.result)) {
        finish(new Error("Codex could not list its models"));
        return;
      }
      if (requestId === 1) {
        send({ method: "initialized" });
        request("model/list", {});
        return;
      }
      const page = Array.isArray(message.result.data) ? message.result.data : [];
      models.push(...page.map(parseModel).filter((model): model is CodexModel => model !== null));
      const cursor = text(message.result.nextCursor);
      if (cursor) request("model/list", { cursor });
      else finish();
    });
    request("initialize", { clientInfo: { name: "cloud-acp", title: "Cloud ACP", version: "1" } });
  });
}

/** When Codex cannot report its models, returns the last list it did report, or an empty one (for example an older CLI). */
export async function listCodexModels(env: NodeJS.ProcessEnv = process.env): Promise<CodexModel[]> {
  const binary = env.CLOUD_ACP_CODEX_BIN || "codex";
  const key = JSON.stringify([binary, env.CODEX_HOME ?? ""]);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.models;
  const entry = {
    expiresAt: Date.now() + CACHE_TTL_MS,
    models: requestCodexModels(binary, env).catch(() => {
      entry.expiresAt = Date.now() + FAILURE_TTL_MS;
      return cached?.models ?? [];
    }),
  };
  cache.set(key, entry);
  return entry.models;
}
