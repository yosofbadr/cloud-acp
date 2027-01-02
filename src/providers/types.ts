import type {
  AuthMethod,
  ClientCapabilities,
  CreateElicitationResponse,
  ElicitationSchema,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";
import type { ClaudeTranscript, EmitSessionUpdate } from "../claude-transcript.js";
import type { PromptImage, SharedImages } from "../claude-images.js";
import type { SessionRecord, Sessions } from "../sessions.js";

export type ProviderName = "claude" | "codex" | "cursor" | "jules" | "copilot" | "devin";

export interface NamedOption {
  id: string;
  name: string;
  description: string;
}

export type PermissionRequester = (
  request: Omit<RequestPermissionRequest, "sessionId">,
) => Promise<RequestPermissionResponse>;

export type FormRequester = (
  message: string,
  requestedSchema: ElicitationSchema,
) => Promise<CreateElicitationResponse>;

export interface ProviderTurn {
  cwd: string;
  remoteId?: string;
  session: SessionRecord;
  mediaDir: string;
  signal: AbortSignal;
  prompt: string;
  emit: (chunk: string) => Promise<void> | void;
  emitUpdate: EmitSessionUpdate;
  requestPermission?: PermissionRequester;
  requestForm?: FormRequester;
  getTranscript?: (remoteId: string) => Promise<ClaudeTranscript | undefined>;
  saveTranscript?: (remoteId: string, transcript: ClaudeTranscript) => Promise<void>;
  updateSession?: (patch: Partial<SessionRecord>) => Promise<void>;
  remember: (remoteId: string) => Promise<void>;
}

export interface SessionLoaderContext {
  session: SessionRecord;
  sessions: Sessions;
  emitUpdate: EmitSessionUpdate;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface RemoteSessionSummary {
  provider: ProviderName;
  remoteId: string;
  title: string | null;
  status: string;
  repo?: string | null;
  branch?: string | null;
  model?: string | null;
  url?: string | null;
  prUrl?: string | null;
  requiresAction?: boolean;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface ListRemoteSessionsOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string | null;
  repo?: string | null;
  includeArchived?: boolean;
  includeBridge?: boolean;
  signal?: AbortSignal;
}

export interface ProviderStatus {
  provider: ProviderName;
  displayName: string;
  configured: boolean;
  ready: boolean;
  detail: string;
}

export interface ProviderT3Registration {
  providerId: string;
  displayName: string;
  accentColor?: string;
  commandArgs: string[];
  env: Array<{ name: string; value: string; sensitive?: boolean }>;
}

export interface SessionConfig {
  configOptions: SessionConfigOption[];
}

export interface CloudProvider {
  readonly id: ProviderName;
  readonly title: string;
  readonly description: string;
  readonly accentColor?: string;
  /** Hands the images of a prompt to the cloud. Without it only text prompts are accepted. */
  shareImages?(cwd: string, images: PromptImage[], signal: AbortSignal): Promise<SharedImages>;
  run(turn: ProviderTurn, env: NodeJS.ProcessEnv): Promise<void>;
  loadSession(ctx: SessionLoaderContext): Promise<void>;
  buildSessionConfig(
    session: Partial<SessionRecord> | undefined,
    env?: NodeJS.ProcessEnv,
  ): SessionConfig | Promise<SessionConfig>;
  applyConfigOption(
    session: Partial<SessionRecord>,
    configId: string,
    value: unknown,
    env?: NodeJS.ProcessEnv,
  ): SessionConfig | Promise<SessionConfig>;
  buildAuthMethods(
    clientCapabilities: ClientCapabilities | undefined,
    env?: NodeJS.ProcessEnv,
  ): AuthMethod[];
  runLogin?(env?: NodeJS.ProcessEnv): Promise<number>;
  listRemoteSessions?(options?: ListRemoteSessionsOptions): Promise<RemoteSessionSummary[]>;
  discoverIntoSessions?(options: {
    sessions: Sessions;
    cwdFilter?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<void>;
  checkStatus(env?: NodeJS.ProcessEnv): Promise<ProviderStatus>;
  t3Registration?(options: {
    env: NodeJS.ProcessEnv;
    relayPort: number;
  }): Promise<ProviderT3Registration | null>;
}
