import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HOOK_SCRIPT_REL_PATH } from "./hooks.mjs";
import {
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_PORT,
  defaultRelayStateRoot,
  loadOrCreateRelaySecret,
  readRelaySecret,
  relaySecretPath,
} from "./relay.mjs";
import { Sessions } from "./sessions.mjs";
import { detectT3ClaudeCloudProvider } from "./t3-sync.mjs";

const execFile = promisify(execFileCallback);

export const LAUNCHD_LABEL = "dev.cloud-acp.relay";
export const SYSTEMD_SERVICE = "cloud-acp-relay.service";
export const DEFAULT_FUNNEL_PORT = 10000;

function packageRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

export function launchdPlistPath(home = homedir()) {
  return join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitPath(home = homedir()) {
  return join(home, ".config", "systemd", "user", SYSTEMD_SERVICE);
}

export async function whichBinary(name, env = process.env) {
  try {
    const { stdout } = await execFile("which", [name], { env, timeout: 5_000 });
    return stdout.trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

export async function resolveClaudeBinary(env = process.env) {
  if (env.CLOUD_ACP_CLAUDE_BIN) return env.CLOUD_ACP_CLAUDE_BIN;
  const onPath = await whichBinary("claude", env);
  if (onPath) return onPath;
  const localBin = join(homedir(), ".local", "bin", "claude");
  if (await stat(localBin).then((s) => s.isFile()).catch(() => false)) {
    return localBin;
  }
  return "claude";
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderLaunchdPlist({ nodeBin, cliPath, stateRoot, port = DEFAULT_RELAY_PORT }) {
  const logPath = join(stateRoot, "relay.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>${xmlEscape(cliPath)}</string>
    <string>relay</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>CLOUD_ACP_STATE_DIR</key>
    <string>${xmlEscape(stateRoot)}</string>
    <key>CLOUD_ACP_RELAY_PORT</key>
    <string>${port}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit({ nodeBin, cliPath, stateRoot, port = DEFAULT_RELAY_PORT }) {
  return `[Unit]
Description=cloud-acp local hook and approval relay
After=network.target

[Service]
Type=simple
ExecStart=${nodeBin} ${cliPath} relay
Environment=CLOUD_ACP_STATE_DIR=${stateRoot}
Environment=CLOUD_ACP_RELAY_PORT=${port}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export async function installRelayService({
  nodeBin = process.execPath,
  cliPath = fileURLToPath(new URL("./cli.mjs", import.meta.url)),
  stateRoot = defaultRelayStateRoot(),
  port = DEFAULT_RELAY_PORT,
  home = homedir(),
  platform = process.platform,
  dryRun = false,
} = {}) {
  await loadOrCreateRelaySecret(stateRoot);
  if (platform === "darwin") {
    const plistPath = launchdPlistPath(home);
    const content = renderLaunchdPlist({ nodeBin, cliPath, stateRoot, port });
    if (!dryRun) {
      await mkdir(dirname(plistPath), { recursive: true });
      await writeFile(plistPath, content);
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;
      await execFile("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { timeout: 10_000 }).catch(() => {});
      await execFile("launchctl", ["bootstrap", `gui/${uid}`, plistPath], { timeout: 10_000 });
    }
    return { platform, servicePath: plistPath, installed: !dryRun };
  }
  if (platform === "linux") {
    const unitPath = systemdUnitPath(home);
    const content = renderSystemdUnit({ nodeBin, cliPath, stateRoot, port });
    if (!dryRun) {
      await mkdir(dirname(unitPath), { recursive: true });
      await writeFile(unitPath, content);
      await execFile("systemctl", ["--user", "daemon-reload"], { timeout: 10_000 });
      await execFile("systemctl", ["--user", "enable", "--now", SYSTEMD_SERVICE], { timeout: 10_000 });
    }
    return { platform, servicePath: unitPath, installed: !dryRun };
  }
  return { platform, servicePath: null, installed: false, reason: `Unsupported platform for service install: ${platform}` };
}

export async function uninstallRelayService({ home = homedir(), platform = process.platform } = {}) {
  if (platform === "darwin") {
    const plistPath = launchdPlistPath(home);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFile("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { timeout: 10_000 }).catch(() => {});
    await rm(plistPath, { force: true });
    return { platform, removed: plistPath };
  }
  if (platform === "linux") {
    const unitPath = systemdUnitPath(home);
    await execFile("systemctl", ["--user", "disable", "--now", SYSTEMD_SERVICE], { timeout: 10_000 }).catch(() => {});
    await rm(unitPath, { force: true });
    await execFile("systemctl", ["--user", "daemon-reload"], { timeout: 10_000 }).catch(() => {});
    return { platform, removed: unitPath };
  }
  return { platform, removed: null };
}

export async function detectTailscaleFunnel({ funnelPort = DEFAULT_FUNNEL_PORT, env = process.env } = {}) {
  const bin = await whichBinary("tailscale", env);
  if (!bin) return { installed: false, capable: false, url: null, active: false };
  try {
    const { stdout } = await execFile(bin, ["status", "--json"], { env, timeout: 8_000 });
    const parsed = JSON.parse(stdout);
    const dns = typeof parsed?.Self?.DNSName === "string" ? parsed.Self.DNSName.replace(/\.$/, "") : null;
    const capKeys = Object.keys(parsed?.Self?.CapMap || {});
    const capable = Boolean(dns && capKeys.some((k) => k === "funnel" || k.includes("/cap/funnel-ports")));
    const funnelStatus = await execFile(bin, ["funnel", "status"], { env, timeout: 8_000 })
      .then((r) => r.stdout)
      .catch(() => "");
    const expectedUrl = dns ? `https://${dns}:${funnelPort}` : null;
    const active = Boolean(expectedUrl && funnelStatus.includes(expectedUrl));
    return { installed: true, bin, capable, dns, url: expectedUrl, active };
  } catch {
    return { installed: true, bin, capable: false, url: null, active: false };
  }
}

export async function configureTailscaleFunnel({
  relayPort = DEFAULT_RELAY_PORT,
  funnelPort = DEFAULT_FUNNEL_PORT,
  env = process.env,
} = {}) {
  const info = await detectTailscaleFunnel({ funnelPort, env });
  if (!info.installed || !info.capable || !info.url) {
    return { configured: false, ...info };
  }
  if (!info.active) {
    await execFile(
      info.bin,
      ["funnel", "--bg", `--https=${funnelPort}`, `http://${DEFAULT_RELAY_HOST}:${relayPort}`],
      { env, timeout: 15_000 },
    );
  }
  return { configured: true, ...info, active: true };
}

export const CLAUDE_ACCENT_COLOR = "#d97757";

export async function resolveCodexBinary(env = process.env) {
  if (env.CLOUD_ACP_CODEX_BIN) return env.CLOUD_ACP_CODEX_BIN;
  const onPath = await whichBinary("codex", env);
  return onPath || "codex";
}

export async function configureT3CodeProvider({
  t3Home = process.env.T3CODE_HOME || join(homedir(), ".t3"),
  nodeBin = process.execPath,
  cliPath = fileURLToPath(new URL("./cli.mjs", import.meta.url)),
  claudeBin,
  codexBin,
  includeCodex = false,
  relayPort = DEFAULT_RELAY_PORT,
  providerId = "acpRegistry_claude_cloud",
  dryRun = false,
} = {}) {
  const settingsPath = join(t3Home, "userdata", "settings.json");
  const raw = await readFile(settingsPath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) {
    return { configured: false, settingsPath, reason: "T3 Code settings.json not found" };
  }

  const settings = JSON.parse(raw);
  const existingId = await detectT3ClaudeCloudProvider({ t3Home });
  const targetId = existingId || providerId;
  const resolvedClaude = claudeBin || (await resolveClaudeBinary());

  settings.providerInstances = settings.providerInstances && typeof settings.providerInstances === "object"
    ? settings.providerInstances
    : {};
  const previous = settings.providerInstances[targetId] || {};
  const envMap = new Map(
    (Array.isArray(previous.environment) ? previous.environment : [])
      .filter((entry) => entry && typeof entry.name === "string")
      .map((entry) => [entry.name, entry]),
  );
  envMap.set("CLOUD_ACP_CLAUDE_BIN", { name: "CLOUD_ACP_CLAUDE_BIN", value: resolvedClaude, sensitive: false });
  envMap.set("CLOUD_ACP_AUTO_BRANCH", { name: "CLOUD_ACP_AUTO_BRANCH", value: "1", sensitive: false });
  envMap.set("CLOUD_ACP_RELAY_PORT", { name: "CLOUD_ACP_RELAY_PORT", value: String(relayPort), sensitive: false });

  settings.providerInstances[targetId] = {
    ...previous,
    driver: "acpRegistry",
    enabled: true,
    displayName: previous.displayName || "Claude Cloud",
    accentColor: previous.accentColor || CLAUDE_ACCENT_COLOR,
    config: {
      source: "local",
      commandPath: nodeBin,
      commandArgs: [cliPath, "claude"],
    },
    environment: [...envMap.values()],
  };

  let codexProviderId = null;
  if (includeCodex) {
    codexProviderId = "acpRegistry_codex_cloud";
    const resolvedCodex = codexBin || (await resolveCodexBinary());
    const prevCodex = settings.providerInstances[codexProviderId] || {};
    const codexEnv = new Map(
      (Array.isArray(prevCodex.environment) ? prevCodex.environment : [])
        .filter((entry) => entry && typeof entry.name === "string")
        .map((entry) => [entry.name, entry]),
    );
    codexEnv.set("CLOUD_ACP_CODEX_BIN", { name: "CLOUD_ACP_CODEX_BIN", value: resolvedCodex, sensitive: false });
    settings.providerInstances[codexProviderId] = {
      ...prevCodex,
      driver: "acpRegistry",
      enabled: true,
      displayName: prevCodex.displayName || "Codex Cloud",
      config: {
        source: "local",
        commandPath: nodeBin,
        commandArgs: [cliPath, "codex"],
      },
      environment: [...codexEnv.values()],
    };
  }

  if (!dryRun) {
    await writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
  return { configured: !dryRun, providerId: targetId, codexProviderId, settingsPath, created: !existingId };
}

export async function installBundledSkills({
  home = homedir(),
  force = false,
  dryRun = false,
} = {}) {
  const skillsSrc = join(packageRoot(), "skills");
  const skillNames = ["claude-cloud", "setup-cloud-acp"];
  const targets = [join(home, ".claude", "skills")];
  const installed = [];
  const skipped = [];

  for (const base of targets) {
    for (const name of skillNames) {
      const src = join(skillsSrc, name);
      const dest = join(base, name);
      const srcExists = await stat(src).then((s) => s.isDirectory()).catch(() => false);
      if (!srcExists) continue;
      const destExists = await stat(dest).then(() => true).catch(() => false);
      if (destExists && !force) {
        skipped.push(dest);
        continue;
      }
      if (!dryRun) {
        await mkdir(base, { recursive: true });
        await cp(src, dest, { recursive: true, force: true });
      }
      installed.push(dest);
    }
  }
  return { installed, skipped };
}

export async function runDoctor({
  cwd = process.cwd(),
  stateRoot = defaultRelayStateRoot(),
  port = DEFAULT_RELAY_PORT,
  funnelPort = DEFAULT_FUNNEL_PORT,
  t3Home = process.env.T3CODE_HOME || join(homedir(), ".t3"),
  env = process.env,
} = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  const major = Number(process.versions.node.split(".")[0]);
  add("node", major >= 22, `${process.version} (${process.execPath})`);

  const claudeBin = await resolveClaudeBinary(env);
  const claudeVer = await execFile(claudeBin, ["--version"], { env, timeout: 5_000 })
    .then((r) => r.stdout.trim().split(/\r?\n/)[0])
    .catch(() => null);
  add("claude-cli", Boolean(claudeVer), claudeVer ? `${claudeVer} (${claudeBin})` : `missing (${claudeBin})`);

  const secret = await readRelaySecret(stateRoot, env);
  add("relay-secret", Boolean(secret), secret ? relaySecretPath(stateRoot) : "not created yet (run `cloud-acp setup --install`)");

  const relayBase = env.CLOUD_ACP_RELAY_URL || `http://${DEFAULT_RELAY_HOST}:${port}`;
  let relayStatus = null;
  if (secret) {
    relayStatus = await fetch(`${relayBase}/internal/status`, {
      headers: { "x-cloud-acp-secret": secret },
      signal: AbortSignal.timeout(2_500),
    }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  } else {
    relayStatus = await fetch(`${relayBase}/health`, { signal: AbortSignal.timeout(2_500) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  add(
    "relay-local",
    Boolean(relayStatus?.ok),
    relayStatus?.ok
      ? `${relayBase} (${relayStatus.subscribers ?? 0} watching, ${relayStatus.pendingPermissions ?? 0} pending approvals)`
      : `not running at ${relayBase}`,
  );

  const funnel = await detectTailscaleFunnel({ funnelPort, env });
  const publicUrl = env.CLOUD_ACP_HOOK_URL || (funnel.active ? funnel.url : null);
  if (publicUrl) {
    const pubHealth = await fetch(`${publicUrl.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(4_000) })
      .then((r) => r.ok)
      .catch(() => false);
    const pubInternalBlocked = secret
      ? await fetch(`${publicUrl.replace(/\/+$/, "")}/internal/status`, {
          headers: { "x-cloud-acp-secret": secret },
          signal: AbortSignal.timeout(4_000),
        }).then((r) => r.status === 403).catch(() => false)
      : true;
    add(
      "relay-https",
      pubHealth && pubInternalBlocked,
      pubHealth && pubInternalBlocked
        ? `${publicUrl} reachable; /internal/* blocked (403)`
        : `${publicUrl} check failed (health=${pubHealth}, internalBlocked=${pubInternalBlocked})`,
    );
  } else {
    add(
      "relay-https",
      false,
      funnel.installed && funnel.capable
        ? `Tailscale Funnel available but not enabled (run \`cloud-acp setup --install\`)`
        : "no public HTTPS tunnel detected (enable Tailscale Funnel or run cloudflared)",
    );
  }

  const t3Provider = await detectT3ClaudeCloudProvider({ t3Home });
  add("t3-provider", Boolean(t3Provider), t3Provider ? `configured (${t3Provider})` : "not configured in T3 Code");

  const inGit = await execFile("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5_000 })
    .then((r) => r.stdout.trim())
    .catch(() => null);
  if (inGit) {
    const hookFile = join(inGit, HOOK_SCRIPT_REL_PATH);
    const hasHook = await stat(hookFile).then((s) => s.isFile()).catch(() => false);
    const ignored = hasHook
      ? await execFile("git", ["-C", inGit, "check-ignore", "-q", HOOK_SCRIPT_REL_PATH], { timeout: 5_000 })
          .then(() => true)
          .catch(() => false)
      : false;
    add(
      "repo-hooks",
      hasHook && !ignored,
      hasHook
        ? (ignored ? `${HOOK_SCRIPT_REL_PATH} exists but is gitignored` : `${HOOK_SCRIPT_REL_PATH} installed in ${inGit}`)
        : `not installed in ${inGit} (run \`cloud-acp init-hooks\`)`,
    );
  }

  const sessions = new Sessions(join(stateRoot, "claude"));
  const pruned = await sessions.pruneEmpty();
  return {
    ok: checks.every((c) => c.ok),
    checks,
    prunedEmptySessions: pruned,
    publicUrl,
  };
}
