import { claudeProvider } from "./claude.js";
import { codexProvider } from "./codex.js";
import { copilotProvider } from "./copilot.js";
import { cursorProvider } from "./cursor.js";
import { devinProvider } from "./devin.js";
import { julesProvider } from "./jules.js";
import type { CloudProvider, ProviderName, ProviderTurn, SessionLoaderContext } from "./types.js";

export const PROVIDER_NAMES: readonly ProviderName[] = [
  "claude",
  "codex",
  "cursor",
  "jules",
  "copilot",
  "devin",
] as const;

export const providerRegistry: Record<ProviderName, CloudProvider> = {
  claude: claudeProvider,
  codex: codexProvider,
  cursor: cursorProvider,
  jules: julesProvider,
  copilot: copilotProvider,
  devin: devinProvider,
};

export function isProviderName(value: string): value is ProviderName {
  return Object.hasOwn(providerRegistry, value);
}

export function getProvider(name: ProviderName): CloudProvider {
  return providerRegistry[name];
}

export const providers: Record<ProviderName, (turn: ProviderTurn, env: NodeJS.ProcessEnv) => Promise<void>> = {
  claude: (turn, env) => claudeProvider.run(turn, env),
  codex: (turn, env) => codexProvider.run(turn, env),
  cursor: (turn, env) => cursorProvider.run(turn, env),
  jules: (turn, env) => julesProvider.run(turn, env),
  copilot: (turn, env) => copilotProvider.run(turn, env),
  devin: (turn, env) => devinProvider.run(turn, env),
};

export const loaders: Record<ProviderName, (ctx: SessionLoaderContext) => Promise<void>> = {
  claude: (ctx) => claudeProvider.loadSession(ctx),
  codex: (ctx) => codexProvider.loadSession(ctx),
  cursor: (ctx) => cursorProvider.loadSession(ctx),
  jules: (ctx) => julesProvider.loadSession(ctx),
  copilot: (ctx) => copilotProvider.loadSession(ctx),
  devin: (ctx) => devinProvider.loadSession(ctx),
};

export type {
  CloudProvider,
  FormRequester,
  ListRemoteSessionsOptions,
  NamedOption,
  PermissionRequester,
  ProviderName,
  ProviderStatus,
  ProviderT3Registration,
  ProviderTurn,
  RemoteSessionSummary,
  SessionLoaderContext,
} from "./types.js";

export {
  CLAUDE_ACCENT_COLOR,
  applyClaudeConfigOption,
  buildClaudeSessionConfig,
  claudeEnvironmentOptions,
  claudeModelOptions,
  claudeProvider,
} from "./claude.js";

export {
  CODEX_ACCENT_COLOR,
  applyCodexConfigOption,
  buildCodexSessionConfig,
  codexEnvironmentOptions,
  codexModelOptions,
  codexProvider,
} from "./codex.js";

export {
  CURSOR_ACCENT_COLOR,
  applyCursorConfigOption,
  buildCursorSessionConfig,
  cursorModelOptions,
  cursorProvider,
  extractCursorAgentId,
  listCursorCloudAgents,
} from "./cursor.js";

export {
  JULES_ACCENT_COLOR,
  applyJulesConfigOption,
  buildJulesSessionConfig,
  julesProvider,
  listJulesSessions,
} from "./jules.js";

export {
  COPILOT_ACCENT_COLOR,
  applyCopilotConfigOption,
  buildCopilotSessionConfig,
  copilotAgentOptions,
  copilotProvider,
  listCopilotTasks,
} from "./copilot.js";

export {
  DEVIN_ACCENT_COLOR,
  applyDevinConfigOption,
  buildDevinSessionConfig,
  devinPlaybookOptions,
  devinProvider,
  listDevinSessions,
} from "./devin.js";

export {
  HttpApiError,
  checkLocalGitCloudNotice,
  sessionNameFromPrompt,
} from "./utils.js";
