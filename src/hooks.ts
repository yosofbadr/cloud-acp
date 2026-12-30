import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { QUESTION_INSTRUCTIONS, UNATTENDED_MARKER } from "./questions.js";

const execFile = promisify(execFileCallback);

export const HOOK_SCRIPT_REL_PATH = ".claude/hooks/cloud-acp-hook.mjs";

export const CLOUD_ACP_HOOK_SCRIPT = `#!/usr/bin/env node
// In Claude Code Cloud (CLAUDE_CODE_REMOTE=true), turns question and plan prompts nobody can
// answer into a question at the end of the turn, and bridges hook events and PermissionRequest
// prompts to a local cloud-acp relay when one is configured. No-ops locally.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

if (process.env.CLAUDE_CODE_REMOTE !== "true") {
  process.exit(0);
}

let rawInput = "";
try {
  rawInput = readFileSync(0, "utf8");
} catch {
  process.exit(0);
}

let input = {};
try {
  input = rawInput.trim() ? JSON.parse(rawInput) : {};
} catch {
  process.exit(0);
}

const hookEvent = process.argv[2] || input.hook_event_name || "Event";
const isPermission = hookEvent === "PermissionRequest";

function startedByAgent() {
  const marker = ${JSON.stringify(UNATTENDED_MARKER)};
  try {
    // Only what was sent to the session counts: one that merely reads this file has the marker in a tool result.
    return readFileSync(input.transcript_path, "utf8").split("\\n").some((line) => {
      if (!line.includes(marker)) return false;
      const record = JSON.parse(line);
      if (record.type !== "user") return false;
      const content = record.message?.content;
      const texts = typeof content === "string"
        ? [content]
        : (content ?? []).filter((block) => block.type === "text").map((block) => block.text);
      return texts.some((text) => text.includes(marker));
    });
  } catch {
    return false;
  }
}

if (
  hookEvent === "PreToolUse" &&
  ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"].includes(input.tool_name) &&
  startedByAgent()
) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Nobody can answer this prompt here. " + ${JSON.stringify(QUESTION_INSTRUCTIONS)},
    },
  }) + "\\n");
  process.exit(0);
}

const baseUrl = (process.env.CLOUD_ACP_HOOK_URL || "").trim().replace(/\\/+$/, "");
const secret = (process.env.CLOUD_ACP_HOOK_SECRET || "").trim();
if (!baseUrl || !secret) {
  process.exit(0);
}

function gitValue(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const payload = {
  hookEvent,
  repo: gitValue(["remote", "get-url", "origin"]),
  branch: gitValue(["branch", "--show-current"]) || process.env.CLAUDE_CODE_BASE_REF || "",
  baseRef: process.env.CLAUDE_CODE_BASE_REF || "",
  input,
};

const endpoint = isPermission ? \`\${baseUrl}/hook/permission\` : \`\${baseUrl}/hook/event\`;
const timeoutMs = isPermission ? 530_000 : 5_000;

try {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: \`Bearer \${secret}\`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (isPermission && response.ok) {
    const text = (await response.text()).trim();
    if (text && text !== "{}") {
      process.stdout.write(text + "\\n");
    }
  }
} catch {
  // Never block or crash the cloud session if the local relay is offline.
}
`;

const HOOK_EVENTS = [
  { name: "SessionStart", timeout: 10 },
  { name: "UserPromptSubmit", timeout: 10 },
  { name: "PreToolUse", timeout: 10 },
  { name: "PostToolUse", timeout: 10 },
  { name: "PostToolUseFailure", timeout: 10 },
  { name: "PermissionRequest", timeout: 540 },
  { name: "Notification", timeout: 10 },
  { name: "Stop", timeout: 10 },
] as const;

interface HookCommandConfig {
  type?: string;
  command?: string;
  timeout?: number;
}

interface HookMatcherEntry {
  hooks?: HookCommandConfig[];
  [key: string]: unknown;
}

interface ClaudeRepoSettings {
  hooks?: Record<string, HookMatcherEntry[]>;
  [key: string]: unknown;
}

export interface InstallHooksResult {
  scriptPath: string;
  settingsPath: string;
  events: string[];
  gitignoreUpdated: boolean;
  addedRules: string[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function hookCommandFor(eventName: string): string {
  return `node "\${CLAUDE_PROJECT_DIR:-.}/${HOOK_SCRIPT_REL_PATH}" ${eventName}`;
}

async function isGitIgnored(repoDir: string, relPath: string): Promise<boolean> {
  try {
    await execFile("git", ["-C", repoDir, "check-ignore", "-q", relPath], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function ensureNotGitIgnored(repoDir: string): Promise<{ gitignoreUpdated: boolean; addedRules: string[] }> {
  const scriptIgnored = await isGitIgnored(repoDir, HOOK_SCRIPT_REL_PATH);
  const settingsIgnored = await isGitIgnored(repoDir, ".claude/settings.json");
  if (!scriptIgnored && !settingsIgnored) return { gitignoreUpdated: false, addedRules: [] };

  const gitignorePath = join(repoDir, ".gitignore");
  const existing = await readFile(gitignorePath, "utf8").catch((error: unknown) => {
    if (isErrnoException(error) && error.code === "ENOENT") return null;
    throw error;
  });
  if (existing === null) return { gitignoreUpdated: false, addedRules: [] };

  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  const needed: string[] = [];
  if (settingsIgnored && !lines.includes("!.claude/settings.json")) {
    needed.push("!.claude/settings.json");
  }
  if (scriptIgnored) {
    if (!lines.includes("!.claude/hooks/")) needed.push("!.claude/hooks/");
    if (!lines.includes(`!${HOOK_SCRIPT_REL_PATH}`)) needed.push(`!${HOOK_SCRIPT_REL_PATH}`);
  }
  if (needed.length === 0) return { gitignoreUpdated: false, addedRules: [] };

  const sep = existing.endsWith("\n") ? "" : "\n";
  await writeFile(gitignorePath, `${existing}${sep}${needed.join("\n")}\n`);
  return { gitignoreUpdated: true, addedRules: needed };
}

export async function installHooksInRepo(repoDir: string): Promise<InstallHooksResult> {
  const claudeDir = join(repoDir, ".claude");
  const hooksDir = join(claudeDir, "hooks");
  const scriptPath = join(repoDir, HOOK_SCRIPT_REL_PATH);
  const settingsPath = join(claudeDir, "settings.json");

  await mkdir(hooksDir, { recursive: true });
  await writeFile(scriptPath, CLOUD_ACP_HOOK_SCRIPT, { mode: 0o755 });
  await chmod(scriptPath, 0o755);

  let settings: ClaudeRepoSettings = {};
  const existingText = await readFile(settingsPath, "utf8").catch((error: unknown) => {
    if (isErrnoException(error) && error.code === "ENOENT") return null;
    throw error;
  });
  if (existingText !== null) {
    settings = JSON.parse(existingText) as ClaudeRepoSettings;
  }

  const hooks: Record<string, HookMatcherEntry[]> = settings.hooks && typeof settings.hooks === "object"
    ? { ...settings.hooks }
    : {};
  for (const { name, timeout } of HOOK_EVENTS) {
    const command = hookCommandFor(name);
    const list = Array.isArray(hooks[name]) ? [...hooks[name]] : [];
    const alreadyInstalled = list.some((entry) =>
      Array.isArray(entry?.hooks) && entry.hooks.some((h) => h?.command === command),
    );
    if (!alreadyInstalled) {
      list.push({
        hooks: [{ type: "command", command, timeout }],
      });
    }
    hooks[name] = list;
  }

  settings.hooks = hooks;
  await writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  const ignoreResult = await ensureNotGitIgnored(repoDir);
  return {
    scriptPath,
    settingsPath,
    events: HOOK_EVENTS.map((e) => e.name),
    ...ignoreResult,
  };
}
