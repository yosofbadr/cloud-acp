import { spawn } from "node:child_process";
import { rmSync, rmdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SessionUpdate, ToolCallContent, ToolKind } from "@agentclientprotocol/sdk";
import {
  CloudControlUnsupportedError,
  getCloudSession,
  getCloudSessionTranscript,
  type ClaudeCloudRpcClient,
} from "./claude-cloud-client.js";
import { renderQuestionBlocks } from "./questions.js";
import { relayGetCloudSessionTranscript } from "./relay.js";

export const claudeSessionIdPattern = /^(?:session|cse)_[A-Za-z0-9]+$/;
const claudeSessionIdInText = /(?:https:\/\/claude\.ai\/code\/|Session ID:\s*|--teleport\s+|(?:^|[\s/]))((?:session|cse)_[A-Za-z0-9]+)\b/;
const claudeSessionIdsGlobal = /(?:https:\/\/claude\.ai\/code\/|Session ID:\s*|--teleport\s+)((?:session|cse)_[A-Za-z0-9]+)\b/g;
const teleportRepoPattern = /from a checkout of ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i;
const localCommandPattern = /^\s*(?:<local-command-caveat>|<local-command-stdout>|<command-name>\/(?:cost|usage)<\/command-name>|<task-notification>)/;
const localCommandOutputPattern = /^\s*<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/;
const commandRecordPattern = /^\s*(?:<command-message>[\s\S]*?<\/command-message>\s*)?<command-name>(\/[^<\s]+)<\/command-name>/;
const typedCommandPattern = /^\s*(\/\S+)/;
const teleportContinuePrefix = "This session is being continued from another machine.";
const compactSummaryPrefix = "This session is being continued from a previous conversation that ran out of context.";
const orphanedShellNotice = "Background shell command didn't finish before the previous session ended";
const teleportUnfinishedToolPrefix = "[Tool call result not in this copy:";

const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_INLINE_ACP_IMAGE_BYTES = 4 * 1024 * 1024;

const IGNORED_RECORD_TYPES = new Set([
  "api-request-route",
  "api-request-shape",
  "attachment",
  "cost-state",
  "data-flow-incomplete",
  "data-flow-records",
  "derived-from",
  "file-history-snapshot",
  "last-prompt",
  "progress",
  "queue-operation",
  "session-owner",
  "summary",
  "tools-used",
]);

const STOP_SYSTEM_SUBTYPES = new Set(["stop_hook_summary", "turn_duration"]);
const MAX_TOOL_OUTPUT_CHARS = 12_000;
const MAX_COMPACT_PROMPT_LINES = 4;
const MAX_COMPACT_PROMPT_CHARS = 280;

export interface TranscriptImage {
  mimeType: string;
  data?: string;
  localPath?: string;
  remotePath?: string;
}

export interface UserTranscriptEvent {
  key: string;
  kind: "user";
  timestamp: string | null;
  text: string;
}

export interface ThoughtTranscriptEvent {
  key: string;
  kind: "thought";
  timestamp: string | null;
  text: string;
}

export interface ToolCallTranscriptEvent {
  key: string;
  kind: "tool_call";
  toolCallId: string;
  timestamp: string | null;
  name: string;
  input: Record<string, unknown>;
  localImagePath?: string;
}

export interface ToolResultTranscriptEvent {
  key: string;
  kind: "tool_result";
  toolCallId: string;
  timestamp: string | null;
  output: string;
  isError: boolean;
  images?: TranscriptImage[];
}

export interface AssistantTranscriptEvent {
  key: string;
  kind: "assistant";
  timestamp: string | null;
  text: string;
  model: string | null;
  /** The slash command that printed this text. */
  command?: string;
}

export type TranscriptEvent =
  | UserTranscriptEvent
  | ThoughtTranscriptEvent
  | ToolCallTranscriptEvent
  | ToolResultTranscriptEvent
  | AssistantTranscriptEvent;

export interface ParsedClaudeTranscript {
  title: string | null;
  branch: string | null;
  model: string | null;
  vmSessionId: string | null;
  lastTimestamp: string | null;
  turnComplete: boolean;
  hasStopMarker: boolean;
  events: TranscriptEvent[];
}

export interface ClaudeTranscript extends ParsedClaudeTranscript {
  remoteId: string;
  repo: string | null;
  status?: string | null;
  workerStatus?: string | null;
  requiresAction?: boolean;
  needsAction?: string | null;
  source?: "cloud_rpc" | "teleport";
  fetchedAt: string;
}

export type EmitSessionUpdate = (update: SessionUpdate) => Promise<void> | void;

export interface EmitTranscriptOptions {
  mode?: "prompt" | "load";
  suppressUserPrompt?: string;
  fullPrompt?: boolean;
  allEvents?: TranscriptEvent[];
  skipToolCallIds?: Set<string>;
  skipToolResultIds?: Set<string>;
}

export interface FetchClaudeTranscriptOptions {
  remoteId: string;
  cwd?: string | null;
  claudeBin?: string;
  claudeConfigDir?: string;
  mediaDir?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  rpc?: ClaudeCloudRpcClient;
  useRelay?: boolean;
}

// Track in-flight temp directories and temporary teleport transcripts so SIGINT/SIGTERM leaves nothing behind.
const activeTempDirs = new Set<string>();
const activeTempFiles = new Set<string>();
let signalCleanupRegistered = false;

function cleanupActiveTempSync(): void {
  for (const file of activeTempFiles) {
    try { rmSync(file, { force: true }); } catch {}
    try { rmdirSync(dirname(file)); } catch {}
  }
  activeTempFiles.clear();
  for (const dir of activeTempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  activeTempDirs.clear();
}

function registerSignalCleanup(): void {
  if (signalCleanupRegistered) return;
  signalCleanupRegistered = true;
  process.once("exit", cleanupActiveTempSync);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      cleanupActiveTempSync();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function claudeLink(sessionId: string): string {
  return "https://claude.ai/code/" + sessionId;
}

export function extractClaudeSessionId(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (claudeSessionIdPattern.test(trimmed)) return trimmed;
  return trimmed.match(claudeSessionIdInText)?.[1] ?? null;
}

export function extractAllClaudeSessionIds(text: unknown): string[] {
  if (typeof text !== "string") return [];
  const found = new Set<string>();
  for (const match of text.matchAll(claudeSessionIdsGlobal)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}

export function parseRepoSlug(remoteUrl: unknown): string | null {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  const ssh = trimmed.match(/^(?:ssh:\/\/)?git@[^:/]+[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/);
  if (ssh) return ssh[1].toLowerCase();
  const https = trimmed.match(/^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/);
  if (https) return https[1].toLowerCase();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed.toLowerCase();
  return null;
}

function parseOriginFromGitConfig(text: string): string | null {
  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
      continue;
    }
    if (inOrigin) {
      const match = line.match(/^url\s*=\s*(.+)$/);
      if (match) return match[1].trim();
    }
  }
  return null;
}

async function resolveGitConfigPath(repoDir: string): Promise<string | null> {
  const dotGit = join(repoDir, ".git");
  const info = await stat(dotGit).catch(() => null);
  if (!info) return null;
  if (info.isDirectory()) return join(dotGit, "config");
  if (!info.isFile()) return null;
  const content = await readFile(dotGit, "utf8").catch(() => "");
  const gitdirRaw = content.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!gitdirRaw) return null;
  const gitdir = isAbsolute(gitdirRaw) ? gitdirRaw : resolve(repoDir, gitdirRaw);
  const commondirRaw = (await readFile(join(gitdir, "commondir"), "utf8").catch(() => "")).trim();
  if (commondirRaw) {
    const commondir = isAbsolute(commondirRaw) ? commondirRaw : resolve(gitdir, commondirRaw);
    return join(commondir, "config");
  }
  return join(gitdir, "config");
}

export async function readGitOriginSlug(repoDir: string): Promise<string | null> {
  const configPath = await resolveGitConfigPath(repoDir);
  if (!configPath) return null;
  const text = await readFile(configPath, "utf8").catch(() => "");
  const url = parseOriginFromGitConfig(text);
  return parseRepoSlug(url);
}

/** Also finds the checkout that a subdirectory belongs to. */
export async function readEnclosingOriginSlug(directory: string): Promise<string | null> {
  const root = await execCollect("git", ["-C", directory, "rev-parse", "--show-toplevel"], { timeout: 15_000 })
    .then((result) => result.stdout.trim())
    .catch(() => "");
  return readGitOriginSlug(root || directory);
}

export async function isGitRepoWithOrigin(directory: string): Promise<boolean> {
  return Boolean(await readEnclosingOriginSlug(directory));
}

export function defaultWorkspaceRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.CLOUD_ACP_WORKSPACE_ROOTS) {
    return env.CLOUD_ACP_WORKSPACE_ROOTS.split(":").map((p) => p.trim()).filter(Boolean);
  }
  const home = homedir();
  const t3Home = env.T3CODE_HOME || join(home, ".t3");
  return [
    process.cwd(),
    join(t3Home, "projects"),
    join(home, "Projects"),
    join(home, "Code"),
    join(home, "dev"),
    join(home, "src"),
    join(home, "workspace"),
    join(home, "repos"),
  ];
}

export async function findLocalRepoBySlug(
  slug: string,
  { searchRoots = defaultWorkspaceRoots(), extraPaths = [] }: { searchRoots?: string[]; extraPaths?: string[] } = {},
): Promise<string | null> {
  const target = parseRepoSlug(slug);
  if (!target) return null;

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (dir: string): void => {
    const normalized = resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  for (const extra of extraPaths) {
    if (extra) addCandidate(extra);
  }

  for (const root of searchRoots) {
    addCandidate(root);
    const level1 = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of level1) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const dir1 = join(root, entry.name);
      addCandidate(dir1);
      const hasGit = await stat(join(dir1, ".git")).catch(() => null);
      if (hasGit) continue;
      const level2 = await readdir(dir1, { withFileTypes: true }).catch(() => []);
      for (const sub of level2) {
        if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
        if (sub.name.startsWith(".") || sub.name === "node_modules") continue;
        addCandidate(join(dir1, sub.name));
      }
    }
  }

  for (const dir of candidates) {
    const found = await readGitOriginSlug(dir);
    if (found === target) return dir;
  }
  return null;
}

function formatSpawnError(command: string, error: NodeJS.ErrnoException): Error {
  if (error?.code === "ENOENT") {
    return new Error(`Could not find '${command}' on PATH. Install it or override its path via environment variable.`);
  }
  return error;
}

interface ExecCollectResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function execCollect(
  command: string,
  args: string[],
  { cwd, env, timeout = 120_000, signal }: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal } = {},
): Promise<ExecCollectResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Aborted"));
      return;
    }
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-16_000);
    });

    let killTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const stop = (): void => {
      if (killTimer) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    };
    const timeoutTimer = timeout
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, timeout).unref()
      : undefined;
    signal?.addEventListener("abort", stop, { once: true });

    child.once("error", (error: NodeJS.ErrnoException) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      rejectPromise(formatSpawnError(command, error));
    });
    child.once("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      if (signal?.aborted) {
        rejectPromise(signal.reason ?? new Error("Aborted"));
        return;
      }
      resolvePromise({ code, signal: exitSignal, stdout, stderr, timedOut });
    });
  });
}

function parseLastJsonValue(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        continue;
      }
    }
    return null;
  }
}

async function findTranscriptFile(projectsDir: string, localSessionId: string): Promise<string | null> {
  const filename = `${localSessionId}.jsonl`;
  const dirs = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsDir, entry.name, filename);
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile()) return candidate;
  }
  return null;
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (isObject(item) && typeof item.text === "string") return item.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content);
  }
  return "";
}

function extractToolResultImages(content: unknown): TranscriptImage[] {
  if (!Array.isArray(content)) return [];
  const images: TranscriptImage[] = [];
  for (const item of content) {
    if (!isObject(item) || item.type !== "image") continue;
    const source = isObject(item.source) ? item.source : null;
    if (source && source.type !== "base64") continue;
    const rawMime = source ? source.media_type : (item.mimeType ?? item.media_type);
    const data = source ? source.data : item.data;
    if (typeof rawMime !== "string" || typeof data !== "string" || !data) continue;
    const mimeType = rawMime.toLowerCase();
    if (!Object.hasOwn(IMAGE_MIME_EXTENSIONS, mimeType)) continue;
    if (Math.floor(data.length * 0.75) > MAX_IMAGE_BYTES) continue;
    images.push({ mimeType, data });
  }
  return images;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... (${omitted} characters omitted)`;
}

function isLocalTeleportNoise(text: string): boolean {
  if (!text || !text.trim()) return true;
  if (text.startsWith(teleportContinuePrefix)) return true;
  if (text.startsWith(compactSummaryPrefix)) return true;
  if (text.includes(orphanedShellNotice)) return true;
  if (localCommandPattern.test(text)) return true;
  return false;
}

function localCommandName(content: string): string | undefined {
  return (content.match(commandRecordPattern) ?? content.match(typedCommandPattern))?.[1];
}

/** Reading a session through --teleport runs /cost in the copy, which Claude Code can log under another name. */
function withoutTeleportProbe(records: unknown[]): unknown[] {
  const turns: Array<{ index: number; content: unknown }> = [];
  records.forEach((record, index) => {
    if (!isObject(record) || record.isMeta === true) return;
    const message = isObject(record.message) ? record.message : null;
    if (record.type === "system" && record.subtype === "local_command") turns.push({ index, content: record.content });
    else if (record.type === "user" || (record.type === "assistant" && message?.model !== "<synthetic>")) turns.push({ index, content: message?.content });
  });
  const [command, output] = turns.slice(-2);
  if (typeof command?.content !== "string" || typeof output?.content !== "string") return records;
  if (!localCommandName(command.content) || !localCommandOutputPattern.test(output.content)) return records;
  return records.filter((_, index) => index !== command.index && index !== output.index);
}

export function parseClaudeTranscriptRecords(records: unknown[]): ParsedClaudeTranscript {
  const events: TranscriptEvent[] = [];
  let branch: string | null = null;
  let model: string | null = null;
  let title: string | null = null;
  let customTitle: string | null = null;
  let vmSessionId: string | null = null;
  let lastTimestamp: string | null = null;
  let turnComplete = false;
  let hasStopMarker = false;
  let localCommand: string | undefined;
  /** A command such as /context or /compact answers in the record itself, without a reply from the model. */
  const addLocalCommand = (content: string, record: Record<string, unknown>, lineIndex: number): boolean => {
    const output = content.match(localCommandOutputPattern)?.[1];
    if (output === undefined) {
      localCommand = localCommandName(content) ?? localCommand;
      return false;
    }
    if (!output.trim()) return true;
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : null;
    if (timestamp) lastTimestamp = timestamp;
    turnComplete = true;
    hasStopMarker = false;
    events.push({
      key: `${typeof record.uuid === "string" ? record.uuid : `line-${lineIndex}`}:0:assistant`,
      kind: "assistant",
      timestamp,
      text: stripVTControlCharacters(output).trim(),
      model: null,
      command: localCommand,
    });
    return true;
  };

  for (let lineIndex = 0; lineIndex < records.length; lineIndex += 1) {
    const record = records[lineIndex];
    if (!isObject(record)) continue;

    if (typeof record.customTitle === "string" && record.customTitle.trim()) {
      customTitle = record.customTitle.trim();
    }
    if (typeof record.aiTitle === "string" && record.aiTitle.trim()) {
      title = record.aiTitle.trim();
    }
    if (!branch && typeof record.gitBranch === "string" && record.gitBranch.trim()) {
      branch = record.gitBranch.trim();
    }
    if (!vmSessionId && typeof record.sessionId === "string" && record.sessionId.trim()) {
      vmSessionId = record.sessionId.trim();
    }
    if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) continue;

    if (record.type === "system") {
      if (typeof record.subtype === "string" && STOP_SYSTEM_SUBTYPES.has(record.subtype) && events.length > 0) {
        turnComplete = true;
        hasStopMarker = true;
      } else if (record.subtype === "local_command" && typeof record.content === "string") {
        addLocalCommand(record.content, record, lineIndex);
      }
      continue;
    }
    if (typeof record.type === "string" && IGNORED_RECORD_TYPES.has(record.type)) continue;

    const timestamp = typeof record.timestamp === "string" ? record.timestamp : null;
    const recordId = typeof record.uuid === "string" ? record.uuid : `line-${lineIndex}`;
    const message = isObject(record.message) ? record.message : null;

    if (record.type === "user") {
      const content = message?.content;
      if (typeof content === "string") {
        if (addLocalCommand(content, record, lineIndex)) continue;
        const command = content.match(commandRecordPattern)?.[1];
        if (isLocalTeleportNoise(content)) continue;
        if (timestamp) lastTimestamp = timestamp;
        turnComplete = false;
        hasStopMarker = false;
        if (command) continue;
        events.push({
          key: `${recordId}:0:user`,
          kind: "user",
          timestamp,
          text: content.trim(),
        });
      } else if (Array.isArray(content)) {
        const textParts: string[] = [];
        for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
          const block = content[blockIndex];
          if (!isObject(block)) continue;
          if (block.type === "text" && typeof block.text === "string") {
            if (!isLocalTeleportNoise(block.text)) textParts.push(block.text);
          } else if (block.type === "tool_result") {
            const output = stringifyToolResultContent(block.content);
            if (output.trimStart().startsWith(teleportUnfinishedToolPrefix)) {
              // Teleport inserts a placeholder when a tool is still running on the cloud VM;
              // skip it so the tool stays in_progress until its real result lands.
              continue;
            }
            const images = extractToolResultImages(block.content);
            if (timestamp) lastTimestamp = timestamp;
            turnComplete = false;
            hasStopMarker = false;
            const resultEvent: ToolResultTranscriptEvent = {
              key: `${recordId}:${blockIndex}:tool_result`,
              kind: "tool_result",
              toolCallId: typeof block.tool_use_id === "string" ? block.tool_use_id : `${recordId}:${blockIndex}`,
              timestamp,
              output: truncateText(output.trim(), MAX_TOOL_OUTPUT_CHARS),
              isError: Boolean(block.is_error),
            };
            if (images.length > 0) resultEvent.images = images;
            events.push(resultEvent);
          }
        }
        const joined = textParts.join("\n").trim();
        if (joined && !isLocalTeleportNoise(joined)) {
          if (timestamp) lastTimestamp = timestamp;
          turnComplete = false;
          hasStopMarker = false;
          events.push({
            key: `${recordId}:text:user`,
            kind: "user",
            timestamp,
            text: joined,
          });
        }
      }
      continue;
    }

    if (record.type === "assistant") {
      const msgModel = typeof message?.model === "string" ? message.model : null;
      if (msgModel === "<synthetic>") continue;
      if (msgModel) model = msgModel;

      const content = message?.content;
      if (typeof content === "string") {
        if (content.trim()) {
          if (timestamp) lastTimestamp = timestamp;
          turnComplete = true;
          hasStopMarker = false;
          events.push({
            key: `${recordId}:0:assistant`,
            kind: "assistant",
            timestamp,
            text: content.trim(),
            model: msgModel,
          });
        }
      } else if (Array.isArray(content)) {
        for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
          const block = content[blockIndex];
          if (!isObject(block)) continue;
          if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
            if (timestamp) lastTimestamp = timestamp;
            events.push({
              key: `${recordId}:${blockIndex}:thought`,
              kind: "thought",
              timestamp,
              text: block.thinking.trim(),
            });
          } else if (block.type === "tool_use" && typeof block.name === "string") {
            if (timestamp) lastTimestamp = timestamp;
            turnComplete = false;
            hasStopMarker = false;
            events.push({
              key: `${recordId}:${blockIndex}:tool_call`,
              kind: "tool_call",
              toolCallId: typeof block.id === "string" ? block.id : `${recordId}:${blockIndex}`,
              timestamp,
              name: block.name,
              input: isObject(block.input) ? block.input : {},
            });
          } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            if (timestamp) lastTimestamp = timestamp;
            turnComplete = true;
            hasStopMarker = false;
            events.push({
              key: `${recordId}:${blockIndex}:assistant`,
              kind: "assistant",
              timestamp,
              text: block.text.trim(),
              model: msgModel,
            });
          }
        }
      }
    }
  }

  const firstUser = events.find((event): event is UserTranscriptEvent => event.kind === "user");
  const derivedTitle = firstUser
    ? firstUser.text.split(/\r?\n/)[0].trim().slice(0, 80)
    : null;

  return {
    title: customTitle ?? title ?? derivedTitle,
    branch,
    model,
    vmSessionId,
    lastTimestamp,
    turnComplete,
    hasStopMarker,
    events,
  };
}

export function parseClaudeTranscript(jsonlText: string): ParsedClaudeTranscript {
  const records: unknown[] = [];
  for (const rawLine of String(jsonlText || "").split(/\r?\n/)) {
    const raw = rawLine.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isObject(parsed)) records.push(parsed);
    } catch {
      continue;
    }
  }
  return parseClaudeTranscriptRecords(withoutTeleportProbe(records));
}

export async function resolveRepoForSession(
  remoteId: string,
  {
    claudeBin = "claude",
    claudeConfigDir,
    env = process.env,
    signal,
  }: { claudeBin?: string; claudeConfigDir?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!claudeSessionIdPattern.test(remoteId)) {
    throw new Error(`Invalid Claude Cloud session ID: ${remoteId}`);
  }
  if (env.CLOUD_ACP_DISABLE_CLOUD_RPC !== "1") {
    try {
      const detail = await getCloudSession(remoteId, { claudeBin, claudeConfigDir, env, signal });
      if (detail?.repo) return detail.repo;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  registerSignalCleanup();
  const probeDir = await mkdtemp(join(tmpdir(), "cloud-acp-probe-"));
  activeTempDirs.add(probeDir);
  const repoDir = join(probeDir, "repo");
  try {
    await execCollect("git", ["init", "-q", repoDir], { env, signal, timeout: 15_000 });
    await execCollect("git", ["-C", repoDir, "remote", "add", "origin", "https://github.com/example/cloud-acp-probe.git"], {
      env,
      signal,
      timeout: 15_000,
    });
    const result = await execCollect(
      claudeBin,
      ["-p", "--teleport", remoteId, "--settings", JSON.stringify({ disableAllHooks: true }), "--output-format", "json", "/cost"],
      { cwd: repoDir, env, signal, timeout: 45_000 },
    );
    const combined = `${result.stdout}\n${result.stderr}`;
    const match = combined.match(teleportRepoPattern);
    return match ? match[1].replace(/\.+$/, "").toLowerCase() : null;
  } finally {
    activeTempDirs.delete(probeDir);
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = String(value || "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
  return cleaned || fallback;
}

const IMAGE_FILE_EXT_PATTERN = /\.(?:png|jpe?g|webp|gif)$/i;

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === "\"" && i + 1 < command.length) {
        current += command[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      current += ch;
    } else if (ch === "\n" || ch === ";") {
      if (current.trim()) segments.push(current.trim());
      current = "";
    } else if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
    } else {
      current += ch;
    }
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let hasToken = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < segment.length) {
        current += segment[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      hasToken = true;
      current += ch === "'" ? "\0SQ:" : "";
      if (ch === "'") {
        // Track single-quoted spans verbatim without var expansion.
        let lit = "";
        i += 1;
        while (i < segment.length && segment[i] !== "'") {
          lit += segment[i];
          i += 1;
        }
        quote = null;
        current = current.slice(0, -4) + "\0LIT" + lit + "\0END";
      }
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      hasToken = true;
      current += ch;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function expandShellToken(token: string, vars: Record<string, string>): string {
  let out = "";
  let pos = 0;
  while (pos < token.length) {
    const litStart = token.indexOf("\0LIT", pos);
    const chunk = litStart === -1 ? token.slice(pos) : token.slice(pos, litStart);
    out += chunk.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a?: string, b?: string) => {
      const name = a || b || "";
      return Object.hasOwn(vars, name) ? vars[name] : m;
    });
    if (litStart === -1) break;
    const litEnd = token.indexOf("\0END", litStart + 4);
    if (litEnd === -1) {
      out += token.slice(litStart + 4);
      break;
    }
    out += token.slice(litStart + 4, litEnd);
    pos = litEnd + 4;
  }
  return out;
}

function normalizeRemotePosixPath(p: string): string {
  return String(p || "").replace(/^file:\/\//i, "").replace(/\/+/g, "/");
}

function lookupMaterializedImage(
  rawPath: string,
  currentDir: string | null,
  remoteToLocal: Map<string, string>,
): { localPath: string; remoteDir: string; remoteBase: string } | null {
  const expanded = normalizeRemotePosixPath(rawPath);
  if (expanded.startsWith("/")) {
    const resolved = posix.normalize(expanded);
    const hit = remoteToLocal.get(resolved) ?? remoteToLocal.get(expanded);
    return hit ? { localPath: hit, remoteDir: posix.dirname(resolved), remoteBase: posix.basename(resolved) } : null;
  }
  if (currentDir) {
    const resolved = posix.resolve(currentDir, expanded);
    const hit = remoteToLocal.get(resolved);
    if (hit) return { localPath: hit, remoteDir: posix.dirname(resolved), remoteBase: posix.basename(resolved) };
  }
  // If `cd` wasn't captured, match a unique materialized image with the same basename.
  const targetBase = posix.basename(expanded);
  let match: { localPath: string; remoteDir: string; remoteBase: string } | null = null;
  for (const [remotePath, localPath] of remoteToLocal.entries()) {
    if (posix.basename(remotePath) === targetBase) {
      if (match) return null;
      match = { localPath, remoteDir: posix.dirname(remotePath), remoteBase: targetBase };
    }
  }
  return match;
}

// Cloud agents frequently Read a temp screenshot (e.g. zz-before.png) and then rename or copy
// it via Bash (`mv zz-before.png card-before.png`) before embedding the renamed path in Markdown.
function propagateShellImageAliases(events: TranscriptEvent[], remoteToLocal: Map<string, string>): void {
  if (remoteToLocal.size === 0) return;
  for (const event of events) {
    if (event.kind !== "tool_call") continue;
    if (event.name !== "Bash" && event.name !== "Shell") continue;
    if (typeof event.input?.command !== "string" || !/\b(?:mv|cp)\b/.test(event.input.command)) continue;

    const vars: Record<string, string> = {};
    let currentDir: string | null = null;
    for (const segment of splitShellSegments(event.input.command)) {
      const rawTokens = tokenizeShellSegment(segment);
      if (rawTokens.length === 0) continue;

      let idx = 0;
      if (rawTokens[idx] === "export") idx += 1;
      while (idx < rawTokens.length) {
        const assign = rawTokens[idx].match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!assign) break;
        vars[assign[1]] = expandShellToken(assign[2], vars);
        idx += 1;
      }
      if (idx >= rawTokens.length) continue;

      const cmd = expandShellToken(rawTokens[idx], vars);
      const rest = rawTokens.slice(idx + 1).map((tok) => expandShellToken(tok, vars));

      if (cmd === "cd" && rest[0]) {
        const target = normalizeRemotePosixPath(rest[0]);
        if (target.startsWith("/")) currentDir = posix.normalize(target);
        else if (currentDir) currentDir = posix.resolve(currentDir, target);
        continue;
      }

      if (cmd !== "mv" && cmd !== "cp") continue;
      const operands: string[] = [];
      let endFlags = false;
      for (const arg of rest) {
        if (!endFlags && arg === "--") {
          endFlags = true;
          continue;
        }
        if (!endFlags && arg.startsWith("-") && arg.length > 1) continue;
        operands.push(arg);
      }
      if (operands.length < 2) continue;

      const dstRaw = normalizeRemotePosixPath(operands[operands.length - 1]);
      const sources = operands.slice(0, -1);
      const multiTarget = sources.length > 1 || dstRaw.endsWith("/") || !IMAGE_FILE_EXT_PATTERN.test(dstRaw);

      for (const srcRaw of sources) {
        const found = lookupMaterializedImage(srcRaw, currentDir, remoteToLocal);
        if (!found) continue;
        const baseDir = currentDir || found.remoteDir;
        const resolvedDst = dstRaw.startsWith("/")
          ? posix.normalize(dstRaw)
          : posix.resolve(baseDir, dstRaw);
        const finalDst = multiTarget
          ? posix.join(resolvedDst, found.remoteBase)
          : resolvedDst;
        remoteToLocal.set(finalDst, found.localPath);
      }
    }
  }
}

function rewriteMarkdownImagePaths(text: string, remoteToLocal: Map<string, string>): string {
  return text.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, (full, alt: string, rawTarget: string) => {
    const trimmed = rawTarget.trim().replace(/^<(.+)>$/, "$1").trim();
    const cleaned = normalizeRemotePosixPath(trimmed);
    const localPath = remoteToLocal.get(cleaned) ?? remoteToLocal.get(posix.normalize(cleaned));
    return localPath ? `![${alt}](${localPath})` : full;
  });
}

// Cloud VM image paths (such as /tmp screenshots) do not exist locally, so write
// the base64 bytes from teleported tool_result blocks to local files and strip
// raw base64 blobs from the cached transcript JSON.
export async function materializeTranscriptImages(
  transcript: ClaudeTranscript,
  mediaRoot: string,
): Promise<ClaudeTranscript> {
  if (!mediaRoot || !transcript?.remoteId || !Array.isArray(transcript.events)) return transcript;

  const toolCallsById = new Map<string, ToolCallTranscriptEvent>();
  for (const event of transcript.events) {
    if (event.kind === "tool_call" && event.toolCallId) {
      toolCallsById.set(event.toolCallId, event);
    }
  }

  const safeRemoteId = sanitizeSegment(transcript.remoteId, "session");
  const remoteToLocal = new Map<string, string>();

  for (const event of transcript.events) {
    if (event.kind !== "tool_result" || !Array.isArray(event.images) || event.images.length === 0) continue;
    const call = toolCallsById.get(event.toolCallId);
    const remotePath =
      typeof call?.input?.file_path === "string" ? call.input.file_path
        : typeof call?.input?.path === "string" ? call.input.path
          : null;
    const rawBase = remotePath ? sanitizeSegment(basename(remotePath), "") : "";
    const stem = rawBase ? rawBase.replace(/\.(?:png|jpe?g|webp|gif)$/i, "") : "image";
    const safeCallId = sanitizeSegment(event.toolCallId, "tool");
    const targetDir = join(mediaRoot, safeRemoteId, safeCallId);
    const materialized: TranscriptImage[] = [];

    for (let idx = 0; idx < event.images.length; idx += 1) {
      const img = event.images[idx];
      const ext = IMAGE_MIME_EXTENSIONS[img.mimeType] || ".png";
      const fileName = idx === 0 && rawBase ? `${stem}${ext}` : `${stem}-${idx + 1}${ext}`;
      const localPath = img.localPath || join(targetDir, fileName);

      if (typeof img.data === "string" && img.data) {
        const existing = await stat(localPath).catch(() => null);
        if (!existing?.isFile()) {
          const buffer = Buffer.from(img.data, "base64");
          if (buffer.length > 0 && buffer.length <= MAX_IMAGE_BYTES) {
            await mkdir(dirname(localPath), { recursive: true, mode: 0o700 });
            await writeFile(localPath, buffer, { mode: 0o600 });
          } else {
            continue;
          }
        }
      }

      materialized.push({
        mimeType: img.mimeType,
        localPath,
        ...(remotePath ? { remotePath } : {}),
      });
    }

    if (materialized.length > 0) {
      event.images = materialized;
      const firstLocal = materialized[0].localPath;
      if (call && firstLocal && toolKindForName(call.name) === "read") {
        call.localImagePath = firstLocal;
      }
      if (remotePath && firstLocal) {
        remoteToLocal.set(normalizeRemotePosixPath(remotePath), firstLocal);
      }
    } else {
      delete event.images;
    }
  }

  if (remoteToLocal.size > 0) {
    propagateShellImageAliases(transcript.events, remoteToLocal);

    const resultsByCallId = new Map<string, ToolResultTranscriptEvent>();
    for (const event of transcript.events) {
      if (event.kind === "tool_result" && event.toolCallId) {
        resultsByCallId.set(event.toolCallId, event);
      }
    }

    for (const event of transcript.events) {
      if (event.kind === "tool_call" && event.name === "SendUserFile" && Array.isArray(event.input?.files)) {
        const result = resultsByCallId.get(event.toolCallId);
        const attached: TranscriptImage[] = [];
        for (const remoteFile of event.input.files) {
          if (typeof remoteFile !== "string") continue;
          const cleaned = normalizeRemotePosixPath(remoteFile);
          const localPath = remoteToLocal.get(cleaned) ?? remoteToLocal.get(posix.normalize(cleaned));
          if (!localPath) continue;
          const ext = localPath.slice(localPath.lastIndexOf(".")).toLowerCase();
          const mimeType = Object.entries(IMAGE_MIME_EXTENSIONS).find(([, e]) => e === ext)?.[0] || "image/png";
          attached.push({ mimeType, localPath, remotePath: remoteFile });
        }
        if (result && attached.length > 0 && (!Array.isArray(result.images) || result.images.length === 0)) {
          result.images = attached;
        }
      } else if (event.kind === "assistant" && typeof event.text === "string") {
        event.text = rewriteMarkdownImagePaths(event.text, remoteToLocal);
      }
    }
  }

  return transcript;
}

export async function fetchClaudeTranscript({
  remoteId,
  cwd,
  claudeBin = "claude",
  claudeConfigDir,
  mediaDir,
  env = process.env,
  signal,
  rpc,
  useRelay = true,
}: FetchClaudeTranscriptOptions): Promise<ClaudeTranscript> {
  if (!claudeSessionIdPattern.test(remoteId)) {
    throw new Error(`Invalid Claude Cloud session ID: ${remoteId}`);
  }

  // Prefer Claude Code's built-in stream-json cloud control requests (~0.6s, no temp clone),
  // sharing one persistent `claude` process via the local relay when available.
  // Only fall back to disposable --teleport if the control RPC is genuinely unsupported.
  if (env.CLOUD_ACP_DISABLE_CLOUD_RPC !== "1") {
    try {
      const relayResult = useRelay
        ? await relayGetCloudSessionTranscript(remoteId, {
            claudeBin,
            claudeConfigDir,
            env,
            signal,
          })
        : null;
      const { session: rpcSession, entries } = relayResult ?? await getCloudSessionTranscript(remoteId, {
        claudeBin,
        claudeConfigDir,
        env,
        signal,
        rpc,
      });
      const parsed = parseClaudeTranscriptRecords(entries);
      const localOriginRepo = cwd ? await readGitOriginSlug(cwd).catch(() => null) : null;
      const rpcStatus = rpcSession?.status ?? null;
      const rpcWorkerStatus = rpcSession?.workerStatus ?? null;
      const requiresAction = Boolean(rpcSession?.requiresAction);
      const rpcRunning = rpcStatus === "running" || rpcWorkerStatus === "running";
      const rpcIdle = (rpcStatus === "idle" || rpcWorkerStatus === "idle") && !requiresAction && !rpcRunning;
      const turnComplete = requiresAction || rpcRunning
        ? false
        : (rpcIdle && parsed.events.length > 0 ? true : parsed.turnComplete);

      const transcript: ClaudeTranscript = {
        remoteId,
        repo: rpcSession?.repo ?? localOriginRepo ?? null,
        branch: rpcSession?.branch || parsed.branch,
        model: rpcSession?.model || parsed.model,
        title: rpcSession?.title || parsed.title,
        status: rpcStatus,
        workerStatus: rpcWorkerStatus,
        requiresAction,
        needsAction: rpcSession?.needsAction ?? null,
        vmSessionId: parsed.vmSessionId,
        lastTimestamp: parsed.lastTimestamp || rpcSession?.lastEventAt || rpcSession?.updatedAt || null,
        turnComplete,
        hasStopMarker: parsed.hasStopMarker || (rpcIdle && parsed.events.length > 0),
        source: "cloud_rpc",
        fetchedAt: new Date().toISOString(),
        events: parsed.events,
      };
      return mediaDir ? await materializeTranscriptImages(transcript, mediaDir) : transcript;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!(error instanceof CloudControlUnsupportedError)) throw error;
      if (!cwd) throw error;
    }
  }

  if (!cwd) {
    throw new Error(`Missing local checkout path for ${remoteId}`);
  }

  const gitCommon = await execCollect("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    env,
    signal,
    timeout: 15_000,
  });
  if (gitCommon.code !== 0) {
    throw new Error(`Cannot teleport ${remoteId}: ${cwd} is not a git repository`);
  }
  const repoRoot = dirname(gitCommon.stdout.trim());
  const originResult = await execCollect("git", ["-C", cwd, "remote", "get-url", "origin"], {
    env,
    signal,
    timeout: 15_000,
  });
  if (originResult.code !== 0) {
    throw new Error(`Cannot teleport ${remoteId}: ${cwd} has no GitHub origin remote`);
  }
  const originUrl = originResult.stdout.trim();

  registerSignalCleanup();
  const tempDir = await mkdtemp(join(tmpdir(), "cloud-acp-teleport-"));
  activeTempDirs.add(tempDir);
  const cloneDir = join(tempDir, "repo");
  const configDir = claudeConfigDir || env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const projectsDir = join(configDir, "projects");
  let tempTranscriptFile: string | null = null;

  try {
    // Teleport checks out the session's branch, so run it inside a disposable shared clone.
    const cloned = await execCollect("git", ["clone", "-q", "--shared", repoRoot, cloneDir], {
      env,
      signal,
      timeout: 30_000,
    });
    if (cloned.code !== 0) {
      throw new Error(`git clone --shared failed: ${cloned.stderr.trim() || `exit ${cloned.code}`}`);
    }
    await execCollect("git", ["-C", cloneDir, "remote", "set-url", "origin", originUrl], {
      env,
      signal,
      timeout: 15_000,
    });

    // Running /cost inside -p --teleport downloads the transcript without invoking the model.
    const teleport = await execCollect(
      claudeBin,
      ["-p", "--teleport", remoteId, "--settings", JSON.stringify({ disableAllHooks: true }), "--output-format", "json", "/cost"],
      { cwd: cloneDir, env, signal, timeout: 120_000 },
    );
    if (teleport.timedOut) {
      throw new Error(`Timed out fetching transcript for ${remoteId}`);
    }
    const parsedOutput = parseLastJsonValue(teleport.stdout);
    const lastEntry = Array.isArray(parsedOutput) ? parsedOutput.at(-1) : parsedOutput;
    const localSessionId = isObject(lastEntry) && typeof lastEntry.session_id === "string" ? lastEntry.session_id : null;
    if (teleport.code !== 0 || !localSessionId) {
      const detail = (teleport.stderr || teleport.stdout || `exit code ${teleport.code}`).trim().slice(0, 400);
      const authHint = /login|auth|unauthori[sz]ed|sign in/i.test(detail) ? " Run `claude auth login` and retry." : "";
      throw new Error(`Claude teleport failed for ${remoteId}: ${detail}${authHint}`);
    }

    tempTranscriptFile = await findTranscriptFile(projectsDir, localSessionId);
    if (!tempTranscriptFile) {
      throw new Error(`Claude teleport did not produce a local transcript for ${remoteId}`);
    }
    activeTempFiles.add(tempTranscriptFile);

    const rawJsonl = await readFile(tempTranscriptFile, "utf8");
    const branchResult = await execCollect("git", ["-C", cloneDir, "branch", "--show-current"], {
      env,
      signal,
      timeout: 10_000,
    });
    const checkedOutBranch = branchResult.code === 0 ? branchResult.stdout.trim() : "";
    const parsed = parseClaudeTranscript(rawJsonl);

    const transcript: ClaudeTranscript = {
      remoteId,
      repo: parseRepoSlug(originUrl),
      branch: checkedOutBranch || parsed.branch,
      model: parsed.model,
      title: parsed.title,
      vmSessionId: parsed.vmSessionId,
      lastTimestamp: parsed.lastTimestamp,
      turnComplete: parsed.turnComplete,
      hasStopMarker: parsed.hasStopMarker,
      source: "teleport",
      fetchedAt: new Date().toISOString(),
      events: parsed.events,
    };
    return mediaDir ? await materializeTranscriptImages(transcript, mediaDir) : transcript;
  } finally {
    if (tempTranscriptFile) {
      activeTempFiles.delete(tempTranscriptFile);
      await rm(tempTranscriptFile, { force: true }).catch(() => {});
      await rmdir(dirname(tempTranscriptFile)).catch(() => {});
    }
    activeTempDirs.delete(tempDir);
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function toolKindForName(name: string): ToolKind {
  switch (name) {
    case "Bash":
    case "Shell":
      return "execute";
    case "Read":
    case "Glob":
    case "Grep":
    case "LS":
      return "read";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return "edit";
    case "WebFetch":
    case "WebSearch":
      return "fetch";
    case "TodoWrite":
    case "Task":
    case "Agent":
      return "think";
    default:
      return "other";
  }
}

export function summarizeToolTitle(name: string, input: unknown): string {
  if (!isObject(input)) return name;
  const detail =
    typeof input.command === "string" ? input.command
      : typeof input.file_path === "string" ? input.file_path
        : typeof input.path === "string" ? input.path
          : typeof input.pattern === "string" ? input.pattern
            : typeof input.url === "string" ? input.url
              : typeof input.query === "string" ? input.query
                : typeof input.description === "string" ? input.description
                  : null;
  if (!detail) return name;
  const oneLine = detail.replace(/\s+/g, " ").trim();
  const clipped = oneLine.length > 90 ? oneLine.slice(0, 87) + "..." : oneLine;
  return `${name}: ${clipped}`;
}

export function formatCompactCloudPrompt(text: string, { fullPrompt = false }: { fullPrompt?: boolean } = {}): string {
  const trimmed = text.trim();
  if (fullPrompt) {
    return trimmed.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  }
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length <= MAX_COMPACT_PROMPT_LINES && trimmed.length <= MAX_COMPACT_PROMPT_CHARS) {
    return lines.map((line) => `> ${line}`).join("\n");
  }
  const preview: string[] = [];
  let charCount = 0;
  for (const line of lines) {
    if (preview.length >= MAX_COMPACT_PROMPT_LINES || charCount + line.length > MAX_COMPACT_PROMPT_CHARS) {
      if (preview.length === 0) preview.push(line.slice(0, MAX_COMPACT_PROMPT_CHARS - 3) + "...");
      break;
    }
    preview.push(line);
    charCount += line.length;
  }
  const hiddenLines = Math.max(lines.length - preview.length, 0);
  const quoted = preview.map((line) => `> ${line}`).join("\n");
  return hiddenLines > 0
    ? `${quoted}\n> *... (${hiddenLines} more lines — open the Claude Cloud link for the full brief)*`
    : quoted;
}

function rewriteImageToolInput(input: unknown, localPath: string): Record<string, unknown> {
  const base: Record<string, unknown> = isObject(input) ? { ...input } : {};
  const remotePath =
    typeof base.file_path === "string" ? base.file_path
      : typeof base.path === "string" ? base.path
        : null;
  if (remotePath && remotePath !== localPath) {
    base.remote_file_path = remotePath;
  }
  base.file_path = localPath;
  if (typeof base.path === "string") {
    base.path = localPath;
  }
  return base;
}

async function loadInlineImageBase64(image: TranscriptImage): Promise<string | null> {
  if (typeof image.data === "string" && image.data) {
    return Math.floor(image.data.length * 0.75) <= MAX_INLINE_ACP_IMAGE_BYTES ? image.data : null;
  }
  if (typeof image.localPath === "string" && image.localPath) {
    const info = await stat(image.localPath).catch(() => null);
    if (!info?.isFile() || info.size === 0 || info.size > MAX_INLINE_ACP_IMAGE_BYTES) return null;
    const buffer = await readFile(image.localPath).catch(() => null);
    return buffer ? buffer.toString("base64") : null;
  }
  return null;
}

export async function emitTranscriptEvents(
  events: TranscriptEvent[],
  emitUpdate: EmitSessionUpdate,
  {
    mode = "prompt",
    suppressUserPrompt,
    fullPrompt = false,
    allEvents,
    skipToolCallIds,
    skipToolResultIds,
  }: EmitTranscriptOptions = {},
): Promise<void> {
  const contextEvents = allEvents ?? events;
  const toolCallsById = new Map<string, ToolCallTranscriptEvent>();
  const toolResultLocalImageById = new Map<string, string>();
  for (const event of contextEvents) {
    if (event.kind === "tool_call" && event.toolCallId) {
      toolCallsById.set(event.toolCallId, event);
    } else if (event.kind === "tool_result" && event.toolCallId && Array.isArray(event.images)) {
      const firstLocal = event.images.find((img) => typeof img.localPath === "string")?.localPath;
      if (firstLocal) toolResultLocalImageById.set(event.toolCallId, firstLocal);
    }
  }

  let suppressed = false;
  for (const event of events) {
    if (event.kind === "user") {
      if (!suppressed && suppressUserPrompt && event.text.trim() === suppressUserPrompt.trim()) {
        suppressed = true;
        continue;
      }
      if (mode === "load") {
        await emitUpdate({
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: event.text },
        });
      } else {
        const quoted = formatCompactCloudPrompt(event.text, { fullPrompt });
        await emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `**Cloud task:**\n${quoted}\n\n` },
        });
      }
    } else if (event.kind === "thought") {
      await emitUpdate({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: event.text },
      });
    } else if (event.kind === "tool_call") {
      const kind = toolKindForName(event.name);
      const localImagePath =
        event.localImagePath ?? (kind === "read" ? toolResultLocalImageById.get(event.toolCallId) : undefined);
      if (skipToolCallIds?.has(event.toolCallId)) {
        if (localImagePath) {
          await emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            locations: [{ path: localImagePath }],
            rawInput: rewriteImageToolInput(event.input, localImagePath),
          });
        }
        continue;
      }
      const rawInput = localImagePath ? rewriteImageToolInput(event.input, localImagePath) : event.input;
      await emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: event.toolCallId,
        title: summarizeToolTitle(event.name, event.input),
        name: event.name,
        kind,
        status: "in_progress",
        rawInput,
        ...(localImagePath ? { locations: [{ path: localImagePath }] } : {}),
      });
    } else if (event.kind === "tool_result") {
      const hasImages = Array.isArray(event.images) && event.images.length > 0;
      if (skipToolResultIds?.has(event.toolCallId) && !hasImages) {
        continue;
      }
      const content: ToolCallContent[] = [];
      const rawOutputBlocks: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> = [];
      if (event.output) {
        content.push({ type: "content", content: { type: "text", text: event.output } });
        rawOutputBlocks.push({ type: "text", text: event.output });
      }
      const matchedCall = toolCallsById.get(event.toolCallId);
      const isReadCall = Boolean(matchedCall && toolKindForName(matchedCall.name) === "read");
      const firstLocalPath = event.images?.find((img) => typeof img.localPath === "string")?.localPath;

      if (Array.isArray(event.images) && event.images.length > 0) {
        for (const img of event.images) {
          const base64 = await loadInlineImageBase64(img);
          if (!base64) continue;
          const imageBlock = { type: "image" as const, mimeType: img.mimeType, data: base64 };
          content.push({ type: "content", content: imageBlock });
          if (!isReadCall) rawOutputBlocks.push(imageBlock);
        }
      }

      await emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId,
        status: event.isError ? "failed" : "completed",
        content,
        ...(isReadCall && firstLocalPath && matchedCall
          ? {
              locations: [{ path: firstLocalPath }],
              rawInput: rewriteImageToolInput(matchedCall.input, firstLocalPath),
            }
          : {}),
        ...(!isReadCall && rawOutputBlocks.some((block) => block.type === "image")
          ? { rawOutput: rawOutputBlocks }
          : {}),
      });
    } else if (event.kind === "assistant") {
      await emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: renderQuestionBlocks(event.text) + "\n" },
      });
    }
  }
}

export function formatTranscriptForTerminal(transcript: ClaudeTranscript): string {
  const lines = [
    `Session:  ${transcript.remoteId}`,
    `Link:     ${claudeLink(transcript.remoteId)}`,
  ];
  if (transcript.title) lines.push(`Title:    ${transcript.title}`);
  if (transcript.repo) lines.push(`Repo:     ${transcript.repo}`);
  if (transcript.branch) lines.push(`Branch:   ${transcript.branch}`);
  if (transcript.model) lines.push(`Model:    ${transcript.model}`);
  lines.push(`Status:   ${transcript.turnComplete ? "idle" : "running"}`);
  lines.push(`Events:   ${transcript.events.length}`, "");

  for (const event of transcript.events) {
    if (event.kind === "user") {
      lines.push(`[user${event.timestamp ? " " + event.timestamp : ""}]`, event.text, "");
    } else if (event.kind === "tool_call") {
      lines.push(`[tool] ${summarizeToolTitle(event.name, event.input)}`);
    } else if (event.kind === "tool_result") {
      const imageNote = event.images?.length
        ? event.images.map((img) => `image: ${img.localPath || img.mimeType}`).join(", ")
        : "";
      const preview = event.output
        ? event.output.split(/\r?\n/)[0].slice(0, 120)
        : (imageNote || "(empty)");
      lines.push(`[${event.isError ? "tool_error" : "tool_result"}] ${preview}`);
    } else if (event.kind === "thought") {
      lines.push(`[thinking] ${event.text.slice(0, 160)}${event.text.length > 160 ? "..." : ""}`);
    } else if (event.kind === "assistant") {
      lines.push(`[assistant${event.timestamp ? " " + event.timestamp : ""}]`, event.text, "");
    }
  }
  return lines.join("\n");
}
