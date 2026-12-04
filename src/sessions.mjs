import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export class Sessions {
  constructor(directory) {
    this.directory = directory;
  }

  async create(cwd) {
    const session = { sessionId: randomUUID(), cwd, updatedAt: new Date().toISOString() };
    await this.save(session);
    return session;
  }

  async get(sessionId) {
    if (!sessionIdPattern.test(sessionId)) return undefined;
    try {
      const raw = await readFile(join(this.directory, sessionId + ".json"), "utf8");
      return JSON.parse(raw);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async save(session) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = join(this.directory, session.sessionId + ".json");
    const temporary = destination + "." + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(session), { mode: 0o600, flag: "wx" });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async list(cwd) {
    const files = await readdir(this.directory).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const sessions = await Promise.all(
      files.filter((name) => name.endsWith(".json")).map((name) => this.get(name.slice(0, -5))),
    );
    return sessions
      .filter((session) => session?.remoteId && (!cwd || session.cwd === cwd))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ sessionId, cwd, updatedAt, title }) => ({ sessionId, cwd, updatedAt, title }));
  }
}
