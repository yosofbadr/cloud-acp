import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const HOOK_SCRIPT_REL_PATH = ".claude/hooks/cloud-acp-hook.mjs";

export const CLOUD_ACP_HOOK_SCRIPT = `#!/usr/bin/env node
// Bridges Claude Code Cloud (CLAUDE_CODE_REMOTE=true) hook events and interactive
// PermissionRequest prompts to a local cloud-acp relay. No-ops locally or when unconfigured.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

if (process.env.CLAUDE_CODE_REMOTE !== "true") {
  process.exit(0);
}

const baseUrl = (process.env.CLOUD_ACP_HOOK_URL || "").trim().replace(/\\/+$/, "");
const secret = (process.env.CLOUD_ACP_HOOK_SECRET || "").trim();
if (!baseUrl || !secret) {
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
  { name: "PreToolUse", timeout: 10 },
  { name: "PostToolUse", timeout: 10 },
  { name: "PostToolUseFailure", timeout: 10 },
  { name: "PermissionRequest", timeout: 540 },
  { name: "Stop", timeout: 10 },
];

function hookCommandFor(eventName) {
  return `node "\${CLAUDE_PROJECT_DIR:-.}/${HOOK_SCRIPT_REL_PATH}" ${eventName}`;
}

export async function installHooksInRepo(repoDir) {
  const claudeDir = join(repoDir, ".claude");
  const hooksDir = join(claudeDir, "hooks");
  const scriptPath = join(repoDir, HOOK_SCRIPT_REL_PATH);
  const settingsPath = join(claudeDir, "settings.json");

  await mkdir(hooksDir, { recursive: true });
  await writeFile(scriptPath, CLOUD_ACP_HOOK_SCRIPT, { mode: 0o755 });
  await chmod(scriptPath, 0o755);

  let settings = {};
  const existingText = await readFile(settingsPath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingText !== null) {
    settings = JSON.parse(existingText);
  }

  const hooks = settings.hooks && typeof settings.hooks === "object" ? { ...settings.hooks } : {};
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
  return { scriptPath, settingsPath, events: HOOK_EVENTS.map((e) => e.name) };
}
