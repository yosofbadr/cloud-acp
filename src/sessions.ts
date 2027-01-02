import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ClaudeTranscript } from "./claude-transcript.js";

const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const safeRemoteIdPattern = /^[A-Za-z0-9_-]{3,128}$/;

export interface SessionRecord {
  sessionId: string;
  cwd: string | null;
  updatedAt: string;
  remoteId?: string;
  title?: string | null;
  status?: string | null;
  repo?: string | null;
  branch?: string | null;
  baseRef?: string | null;
  unattended?: boolean;
  vmSessionId?: string | null;
  url?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  selectedModel?: string;
  /** Model the remote session started with, for providers that cannot change it later. */
  launchModel?: string;
  selectedEffort?: string;
  /** What the cloud session last ran with, so a later pick is sent to it once. */
  appliedModel?: string;
  appliedEffort?: string;
  selectedEnvironment?: string;
  providerOptions?: Record<string, string>;
  syncedEventCount?: number;
  syncedEventKeys?: string[];
  lastSyncedAt?: string;
  t3ThreadId?: string | null;
  t3ProviderId?: string | null;
  lastT3SyncAt?: string;
}

export interface UpsertRemoteInfo {
  remoteId: string;
  cwd?: string | null;
  title?: string | null;
  status?: string | null;
  repo?: string | null;
  branch?: string | null;
  url?: string | null;
  updatedAt?: string;
}

export interface SessionListItem {
  sessionId: string;
  cwd: string;
  updatedAt: string;
  title: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function sessionIdForRemote(provider: string, remoteId: string): string {
  const hash = createHash("sha256").update(`${provider}:${remoteId}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function writeJsonAtomic(destination: string, value: unknown, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = destination + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

function formatListTitle(session: SessionRecord): string {
  const base = session.title || (session.cwd && session.remoteId
    ? `${basename(session.cwd)} / ${session.remoteId.slice(-8)}`
    : session.remoteId || session.sessionId);
  if (session.status && /^(running|awaiting input|requires_action)$/i.test(session.status) && !base.startsWith("[")) {
    const badge = session.status.toLowerCase() === "requires_action" ? "needs approval" : session.status;
    return `[${badge}] ${base}`;
  }
  return base;
}

export class Sessions {
  readonly directory: string;
  readonly transcriptsDirectory: string;
  readonly mediaDirectory: string;
  private readonly ephemeral: Map<string, SessionRecord>;
  private lastWrite: Promise<void> = Promise.resolve();

  constructor(directory: string) {
    this.directory = directory;
    this.transcriptsDirectory = join(directory, "transcripts");
    this.mediaDirectory = join(directory, "media");
    // Unstarted sessions (e.g. client health probes that call session/new without prompting)
    // stay in memory until remember() attaches a real remoteId.
    this.ephemeral = new Map();
  }

  async create(cwd: string, defaults: Partial<SessionRecord> = {}): Promise<SessionRecord> {
    const session: SessionRecord = {
      sessionId: randomUUID(),
      cwd,
      updatedAt: new Date().toISOString(),
      ...defaults,
    };
    this.ephemeral.set(session.sessionId, session);
    return session;
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    if (!sessionIdPattern.test(sessionId)) return undefined;
    if (this.ephemeral.has(sessionId)) return this.ephemeral.get(sessionId);
    try {
      const raw = await readFile(join(this.directory, sessionId + ".json"), "utf8");
      return JSON.parse(raw) as SessionRecord;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
      return undefined;
    }
  }

  async save(session: SessionRecord): Promise<void> {
    if (!session.remoteId) {
      this.ephemeral.set(session.sessionId, session);
      return;
    }
    this.ephemeral.delete(session.sessionId);
    // In order, so a slower write of an older state never lands last.
    const write = this.lastWrite.then(() => writeJsonAtomic(join(this.directory, session.sessionId + ".json"), session, this.directory));
    this.lastWrite = write.catch(() => {});
    await write;
  }

  async pruneEmpty(): Promise<number> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error: unknown) => {
      if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
      return [];
    });
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fullPath = join(this.directory, entry.name);
      try {
        const parsed = JSON.parse(await readFile(fullPath, "utf8")) as Partial<SessionRecord> | null;
        if (!parsed?.remoteId) {
          await rm(fullPath, { force: true });
          removed += 1;
        }
      } catch {
        continue;
      }
    }
    return removed;
  }

  async all(): Promise<SessionRecord[]> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error: unknown) => {
      if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
      return [];
    });
    const sessions = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => this.get(entry.name.slice(0, -5))),
    );
    return sessions
      .filter((session): session is SessionRecord => Boolean(session))
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  async findByRemoteId(remoteId: string): Promise<SessionRecord | undefined> {
    const sessions = await this.all();
    return sessions.find((session) => session.remoteId === remoteId);
  }

  async upsertRemote(
    provider: string,
    info: UpsertRemoteInfo,
  ): Promise<{ session: SessionRecord; created: boolean; statusChanged: boolean }> {
    const existing = await this.findByRemoteId(info.remoteId);
    const sessionId = existing?.sessionId ?? sessionIdForRemote(provider, info.remoteId);
    const previous = existing ?? (await this.get(sessionId));
    const now = new Date().toISOString();
    const statusChanged = Boolean(info.status && info.status !== previous?.status);
    const next: SessionRecord = {
      ...previous,
      sessionId,
      remoteId: info.remoteId,
      cwd: info.cwd ?? previous?.cwd ?? null,
      title: info.title ?? previous?.title ?? null,
      status: info.status ?? previous?.status ?? null,
      repo: info.repo ?? previous?.repo ?? null,
      branch: info.branch ?? previous?.branch ?? null,
      url: info.url ?? previous?.url ?? null,
      updatedAt: info.updatedAt ?? (statusChanged || !previous ? now : previous.updatedAt),
    };
    if (!next.title && next.cwd) {
      next.title = `${basename(next.cwd)} / ${info.remoteId.slice(-8)}`;
    }
    await this.save(next);
    return { session: next, created: !previous, statusChanged };
  }

  async list(cwd?: string): Promise<SessionListItem[]> {
    const sessions = await this.all();
    return sessions
      .filter((session): session is SessionRecord & { remoteId: string; cwd: string } =>
        Boolean(session.remoteId && session.cwd && (!cwd || session.cwd === cwd)),
      )
      .map((session) => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        title: formatListTitle(session),
      }));
  }

  transcriptPath(remoteId: string): string {
    if (!safeRemoteIdPattern.test(remoteId)) {
      throw new Error(`Invalid remote session ID: ${remoteId}`);
    }
    return join(this.transcriptsDirectory, remoteId + ".json");
  }

  async getTranscript(remoteId: string): Promise<ClaudeTranscript | undefined> {
    try {
      const raw = await readFile(this.transcriptPath(remoteId), "utf8");
      return JSON.parse(raw) as ClaudeTranscript;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
      return undefined;
    }
  }

  async saveTranscript(remoteId: string, transcript: ClaudeTranscript): Promise<void> {
    await writeJsonAtomic(this.transcriptPath(remoteId), transcript, this.transcriptsDirectory);
  }
}
