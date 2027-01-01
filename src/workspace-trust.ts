import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

const execFile = promisify(execFileCallback);

export class WorkspaceTrustRequiredError extends Error {
  constructor(folder: string) {
    super(
      `Claude Code requires workspace trust for ${folder}. ` +
      "Run `claude` in that folder once and accept the trust prompt, then retry.",
    );
    this.name = "WorkspaceTrustRequiredError";
  }
}

/** Claude Code moves the cursor where a space belongs, so stripping those moves alone would join the words. */
export function readableTerminalText(text: string): string {
  return stripVTControlCharacters(text.replace(/\x1b\[[\d;]*[CGHf]/g, " "));
}

const withoutSpaces = (text: string): string => text.replace(/\s+/g, "").toLowerCase();

/** The CLI can print the session name, which may itself mention a trust prompt. */
export function showsTrustPrompt(output: string, sessionName?: string | null): boolean {
  let text = withoutSpaces(readableTerminalText(output));
  if (sessionName) text = text.replaceAll(withoutSpaces(sessionName), " ");
  return /quicksafetycheck|trustthis(?:folder|repository)|doyoutrustthefilesinthisfolder/.test(text);
}

export interface TrustFolders {
  display: string;
  paths: string[];
}

/** Trust on the main checkout covers its worktrees, so that is the folder to name and the first one to record. */
export async function resolveTrustFolders(cwd: string): Promise<TrustFolders> {
  const revParse = (...args: string[]): Promise<string> =>
    execFile("git", ["-C", cwd, "rev-parse", ...args], { timeout: 15_000 })
      .then(({ stdout }) => stdout.replace(/\r?\n$/, ""))
      .catch(() => "");
  const canonical = (path: string): Promise<string> => realpath(path).catch(() => resolve(path));

  const toplevel = await canonical((await revParse("--show-toplevel")) || cwd);
  const commonDir = await revParse("--path-format=absolute", "--git-common-dir");
  const main = commonDir.endsWith("/.git") ? await canonical(dirname(commonDir)) : toplevel;
  return { display: main, paths: [...new Set([main, toplevel])] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Call only after the user approved these folders. */
export async function saveWorkspaceTrust({ display, paths }: TrustFolders, env: NodeJS.ProcessEnv): Promise<void> {
  const configured = join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
  const fail = (problem: string): Error => new Error(
    `Could not record workspace trust: ${configured} ${problem}. ` +
    `Run \`claude\` in ${display} once and accept the trust prompt, then retry.`,
  );

  // Renaming over a symlink would replace it, so write next to the file it points to.
  const file = await realpath(configured).catch(() => configured);
  let raw: string | undefined;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw fail(`could not be read (${(error as Error).message})`);
  }

  let config: unknown = {};
  if (raw !== undefined) {
    try {
      config = JSON.parse(raw);
    } catch {
      throw fail("is not valid JSON and was left unchanged");
    }
  }
  const unexpected = "has an unexpected format and was left unchanged";
  if (!isRecord(config)) throw fail(unexpected);
  const projects = config.projects ?? {};
  if (!isRecord(projects)) throw fail(unexpected);
  for (const path of paths) {
    const project = projects[path] ?? {};
    if (!isRecord(project)) throw fail(unexpected);
    projects[path] = { ...project, hasTrustDialogAccepted: true };
  }
  config.projects = projects;

  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const mode = raw === undefined ? 0o600 : (await stat(file)).mode & 0o777;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(config, null, 2), { mode: 0o600, flag: "wx" });
    await chmod(temporary, mode);
    await rename(temporary, file);
  } catch (error) {
    throw fail(`could not be written (${(error as Error).message})`);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
