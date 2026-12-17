import {
  CopilotClient,
  RuntimeConnection,
  type CopilotSession,
  type SandboxConfig,
  type SessionEvent,
  type SessionOptionsBase,
} from "@microsoft/copilot-sdk";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The SDK client is built synchronously, outside any Effect runtime.
import * as NodeFS from "node:fs";

import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  INVESTIGATION_TOOLS,
  copilotInvestigationDecision,
  copilotInvestigationToolDecision,
} from "./investigationPolicy.ts";

/**
 * The message for a CLI the SDK refused at startup, or undefined for any other failure. The SDK
 * accepts one protocol version, and the CLI reports its own, so the message names what to update.
 */
export function copilotProtocolMismatchMessage(cause: unknown): string | undefined {
  const text = cause instanceof Error ? cause.message : String(cause);
  if (!text.includes("protocol version mismatch")) return undefined;
  const supported = /SDK supports versions (\d+)-(\d+)/u.exec(text);
  const reported = /server reports version (\d+)/u.exec(text);
  return supported !== null && reported !== null && Number(reported[1]) > Number(supported[2])
    ? "This GitHub Copilot CLI is newer than this T3 Code release supports. Update T3 Code, or set Binary path to an older Copilot CLI."
    : "This GitHub Copilot CLI is too old for T3 Code. Update the GitHub Copilot CLI, then retry.";
}

export const MODE_URL = "https://agentclientprotocol.com/protocol/session-modes#";
export const SDK_MODE_BY_ACP_MODE = {
  [`${MODE_URL}agent`]: "interactive",
  [`${MODE_URL}plan`]: "plan",
  [`${MODE_URL}autopilot`]: "autopilot",
} as const;
export type AcpModeId = keyof typeof SDK_MODE_BY_ACP_MODE;
export type SdkMode = (typeof SDK_MODE_BY_ACP_MODE)[AcpModeId];
const SDK_MODE_MAP: ReadonlyMap<string, SdkMode> = new Map(Object.entries(SDK_MODE_BY_ACP_MODE));
export const sdkModeForAcpMode = (modeId: string): SdkMode | undefined => SDK_MODE_MAP.get(modeId);
export const DEFAULT_ACP_MODE_ID: AcpModeId = `${MODE_URL}agent`;
export const ACP_MODE_BY_SDK_MODE: Readonly<Record<SdkMode, AcpModeId>> = {
  interactive: `${MODE_URL}agent`,
  plan: `${MODE_URL}plan`,
  autopilot: `${MODE_URL}autopilot`,
};

export const ACP_MODES = [
  {
    id: `${MODE_URL}agent`,
    name: "Agent",
    description: "Default agent mode for conversational interactions",
  },
  {
    id: `${MODE_URL}plan`,
    name: "Plan",
    description: "Plan mode for creating and executing multi-step plans",
  },
  {
    id: `${MODE_URL}autopilot`,
    name: "Autopilot",
    description:
      "Autonomous mode that enables allow-all and runs until task completion without user interaction (experimental)",
  },
] as const;

export interface CopilotSdkCommand {
  readonly name: string;
  readonly kind?: "builtin" | "skill" | "client";
  readonly aliases?: ReadonlyArray<string>;
  readonly description: string;
  readonly input?: { readonly hint: string };
}

export type CopilotSdkSkill = Awaited<
  ReturnType<CopilotClient["rpc"]["skills"]["discover"]>
>["skills"][number];

export type CopilotSdkCommandResult = Awaited<
  ReturnType<CopilotSession["rpc"]["commands"]["invoke"]>
>;

export type CopilotSdkQuotaResult = Awaited<
  ReturnType<CopilotClient["rpc"]["account"]["getQuota"]>
>;

export type CopilotSdkModelCatalog = Awaited<ReturnType<CopilotClient["rpc"]["models"]["list"]>>;
export type CopilotSdkAutoTier = NonNullable<CopilotSdkModelCatalog["auto"]>["tiers"][number];

export type CopilotSdkSessionConfig = Pick<
  SessionOptionsBase,
  | "clientName"
  | "workingDirectory"
  | "enableConfigDiscovery"
  | "extensionSources"
  | "systemMessage"
  | "events"
  | "mcp"
  | "tools"
  | "permissions"
  | "interaction"
>;

export type CopilotSdkTodo = Awaited<
  ReturnType<CopilotSession["rpc"]["plan"]["readSqlTodos"]>
>["rows"][number];

export interface CopilotSdkSandboxState {
  readonly enabled: boolean;
  /** Set while a `/sandbox … session` choice is in force. */
  readonly sessionChoice: boolean;
}

export interface CopilotSdkSession {
  readonly sessionId: string;
  readonly on: (handler: (event: SessionEvent) => void) => () => void;
  readonly send: (options: {
    readonly prompt: string;
    /** Kept in the session's history in place of `prompt`. */
    readonly displayPrompt?: string;
    readonly clientTurnId?: string;
    readonly attachments?: ReadonlyArray<{
      readonly type: "blob";
      readonly data: string;
      readonly mimeType: string;
    }>;
  }) => Promise<string>;
  readonly abort: () => Promise<void>;
  readonly interruptMainTurn: (flushQueued: boolean) => Promise<void>;
  readonly currentModel: () => Promise<{
    readonly modelId?: string;
    readonly reasoningEffort?: string;
    readonly autoTier?: string;
    readonly pendingAutoTier?: string | null;
    readonly contextTier?: string;
  }>;
  readonly currentMode?: () => Promise<SdkMode>;
  readonly switchModel: CopilotSession["rpc"]["model"]["switchTo"];
  readonly setReasoningEffort: (effort: string) => Promise<void>;
  readonly setAutoTier: (autoTier: string) => Promise<void>;
  readonly setMode: (mode: SdkMode) => Promise<void>;
  readonly permissionMode: () => Promise<"manual" | "assisted" | "allow-all">;
  readonly setPermissionMode: (
    mode: "manual" | "assisted",
  ) => ReturnType<CopilotSession["rpc"]["permissions"]["setMode"]>;
  readonly history: () => Promise<ReadonlyArray<SessionEvent>>;
  readonly disconnect: () => Promise<void>;
  readonly compact: () => Promise<{ readonly success: boolean }>;
  /** Ends a running `/compact`, which `abort` leaves alone. */
  readonly abortCompaction: () => Promise<unknown>;
  /** Removes this event and everything after it. */
  readonly truncate: (eventId: string) => Promise<void>;
  readonly reloadSkills: CopilotSession["rpc"]["skills"]["reload"];
  readonly commands: () => Promise<ReadonlyArray<CopilotSdkCommand>>;
  /** Forgets "Always allow" answers given in this session, not those saved for the folder. */
  readonly resetSessionApprovals: () => Promise<{ readonly success: boolean }>;
  /** Copilot's sandbox in this session, after managed policy had its say. */
  readonly sandboxState: () => Promise<CopilotSdkSandboxState>;
  /** Puts a saved sandbox choice into effect, over any `/sandbox … session` choice. */
  readonly applySandbox: (config: SandboxConfig) => Promise<CopilotSdkSandboxState>;
  readonly schedules: () => Promise<
    ReadonlyArray<{ readonly id: number; readonly prompt: string; readonly nextRunAt: string }>
  >;
  /** False when no schedule has this id. */
  readonly stopSchedule: (id: number) => Promise<boolean>;
  readonly invokeCommand: (
    name: string,
    input: string | undefined,
  ) => Promise<CopilotSdkCommandResult>;
  /** Copilot cancels by agent id, while T3 holds the id of the tool call that started the agent. */
  readonly cancelTask: (toolCallId: string) => Promise<boolean>;
  /** Absent when the session has no server of this name. */
  readonly mcpServerStatus: (server: string) => Promise<string | undefined>;
  /** The page to approve on; absent when saved credentials already connected the server. */
  readonly signInToMcpServer: (server: string) => Promise<string | undefined>;
  /** The rows of the todo table the model keeps in the session's SQL database. */
  readonly todos: () => Promise<ReadonlyArray<CopilotSdkTodo>>;
  readonly mcpAppTools: (
    server: string,
  ) => Promise<ReadonlyArray<ProviderAdapter.ProviderAdapterV2McpTool>>;
  readonly callMcpAppTool: (input: {
    readonly server: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Promise<ProviderAdapter.ProviderAdapterV2McpCallToolResult>;
  readonly readMcpAppResource: (
    server: string,
    uri: string,
  ) => Promise<{ readonly contents: ReadonlyArray<unknown> }>;
}

export interface CopilotSdkClient {
  readonly start: () => Promise<void>;
  /** False once the Copilot process is gone. */
  readonly connected: () => boolean;
  readonly ping: () => Promise<unknown>;
  readonly authStatus: () => Promise<{
    readonly isAuthenticated: boolean;
    readonly login?: string;
  }>;
  readonly getQuota: () => Promise<CopilotSdkQuotaResult>;
  /** By default Copilot leaves out the commands that need a session; `all` lists those too. */
  readonly serverCommands: (all?: boolean) => Promise<ReadonlyArray<CopilotSdkCommand>>;
  /** The skills a thread in `cwd` would load, read without opening a session. */
  readonly discoverSkills: (cwd: string) => Promise<ReadonlyArray<CopilotSdkSkill>>;
  readonly listModels: () => Promise<CopilotSdkModelCatalog>;
  /** The user's own sandbox setting, or undefined when they never made a choice. */
  readonly savedSandbox: () => Promise<SandboxConfig | undefined>;
  readonly createSession: (config: CopilotSdkSessionConfig) => Promise<CopilotSdkSession>;
  readonly resumeSession: (
    sessionId: string,
    config: CopilotSdkSessionConfig,
  ) => Promise<CopilotSdkSession>;
  readonly fork: (sessionId: string, toEventId: string | undefined) => Promise<string>;
  /** A session's saved events, without resuming it. */
  readonly sessionHistory: (sessionId: string) => Promise<ReadonlyArray<SessionEvent>>;
  /** One prompt in a throwaway session with no tools, removed afterwards to keep history clean. */
  readonly generateText: (input: {
    readonly cwd: string;
    readonly model: string;
    readonly prompt: string;
    readonly timeoutMs: number;
    /** Lets the model read the checkout, limited by `copilotInvestigationToolDecision`. */
    readonly investigate?: boolean;
    readonly skipInstructions?: boolean;
    /** Background work such as a title: a free utility model answers first when its reply passes this. */
    readonly utility?: (reply: string) => Promise<boolean>;
    /** The longest the utility model, catalog lookup included, may delay `model`. */
    readonly utilityTimeoutMs?: number;
  }) => Promise<string>;
  readonly stop: () => Promise<unknown>;
  readonly forceStop: () => Promise<void>;
}

export function normalizeMcpAppTool(
  raw: unknown,
): ProviderAdapter.ProviderAdapterV2McpTool | undefined {
  const entry = unknownRecord(raw);
  if (entry === undefined || typeof entry.name !== "string") return undefined;
  return {
    ...entry,
    name: entry.name,
    inputSchema: entry.inputSchema ?? {},
  };
}

function normalizeMcpAppCallToolResult(
  raw: unknown,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult {
  const entry = unknownRecord(raw);
  return {
    content: Array.isArray(entry?.content) ? entry.content : [],
    ...(entry?.structuredContent === undefined
      ? {}
      : { structuredContent: entry.structuredContent }),
    ...(typeof entry?.isError === "boolean" ? { isError: entry.isError } : {}),
    ...(entry?._meta === undefined ? {} : { _meta: entry._meta }),
  };
}

const sandboxState = (state: {
  readonly config: unknown;
  readonly disabledForSession: boolean;
  readonly sessionOverride: boolean | null;
}): CopilotSdkSandboxState => ({
  enabled: unknownRecord(state.config)?.enabled === true && !state.disabledForSession,
  sessionChoice: state.sessionOverride !== null || state.disabledForSession,
});

function wrapSession(session: Awaited<ReturnType<CopilotClient["createSession"]>>) {
  return {
    sessionId: session.sessionId,
    on: (handler) => session.on(handler),
    send: (options) =>
      session.send({
        prompt: options.prompt,
        ...(options.displayPrompt === undefined ? {} : { displayPrompt: options.displayPrompt }),
        ...(options.clientTurnId === undefined ? {} : { clientTurnId: options.clientTurnId }),
        ...(options.attachments === undefined ? {} : { attachments: [...options.attachments] }),
      }),
    abort: () => session.abort(),
    interruptMainTurn: async (flushQueued) => {
      await session.rpc.interruptMainTurn({ flushQueued });
    },
    currentModel: () => session.rpc.model.getCurrent(),
    currentMode: () => session.rpc.mode.get(),
    switchModel: (input) => session.rpc.model.switchTo(input),
    setReasoningEffort: async (reasoningEffort) => {
      await session.rpc.model.setReasoningEffort({ reasoningEffort });
    },
    setAutoTier: async (autoTier) => {
      await session.setAutoTier(autoTier);
    },
    setMode: async (mode) => {
      await session.rpc.mode.set({ mode });
    },
    permissionMode: async () => (await session.rpc.permissions.getMode()).mode,
    setPermissionMode: (mode) => session.rpc.permissions.setMode({ mode }),
    history: () => session.getEvents(),
    disconnect: () => session.disconnect(),
    compact: () => session.rpc.history.compact({ trigger: "manual" }),
    abortCompaction: () => session.rpc.history.abortManualCompaction(),
    truncate: async (eventId) => {
      await session.rpc.history.truncate({ eventId });
    },
    reloadSkills: () => session.rpc.skills.reload(),
    commands: async () => (await session.rpc.commands.list()).commands,
    resetSessionApprovals: () =>
      session.rpc.permissions.resetSessionApprovals({ includeLocation: false }),
    sandboxState: async () => sandboxState(await session.rpc.sandbox.getState()),
    applySandbox: async (config) =>
      sandboxState(
        await session.rpc.sandbox.resetSessionChoices({
          config,
          configSource: config.enabled ? "user_enabled" : "user_disabled",
        }),
      ),
    schedules: async () => (await session.rpc.schedule.list()).entries,
    stopSchedule: async (id) => (await session.rpc.schedule.stop({ id })).entry !== undefined,
    invokeCommand: (name, input) =>
      session.rpc.commands.invoke({ name, ...(input === undefined ? {} : { input }) }),
    mcpServerStatus: async (name) =>
      (await session.rpc.mcp.list()).servers.find((server) => server.name === name)?.status,
    signInToMcpServer: async (serverName) =>
      (await session.rpc.mcp.oauth.login({ serverName, clientName: "T3 Code" })).authorizationUrl,
    todos: async () => (await session.rpc.plan.readSqlTodos()).rows,
    mcpAppTools: async (serverName) =>
      (
        await session.rpc.mcp.apps.listTools({ serverName, originServerName: serverName })
      ).tools.flatMap((tool) => {
        const normalized = normalizeMcpAppTool(tool);
        return normalized === undefined ? [] : [normalized];
      }),
    callMcpAppTool: async ({ server, tool, arguments: toolArguments }) =>
      normalizeMcpAppCallToolResult(
        await session.rpc.mcp.apps.callTool({
          serverName: server,
          toolName: tool,
          // ProviderAdapter types MCP tool arguments as Record<string, unknown>; the SDK expects JSON values.
          arguments: toolArguments as NonNullable<
            Parameters<CopilotSession["rpc"]["mcp"]["apps"]["callTool"]>[0]["arguments"]
          >,
          originServerName: server,
        }),
      ),
    readMcpAppResource: async (serverName, uri) => {
      const result = await session.rpc.mcp.apps.readResource({ serverName, uri });
      return { contents: result.contents };
    },
    cancelTask: async (toolCallId) => {
      const { tasks } = await session.rpc.tasks.list();
      const task = tasks.find(
        (candidate) => "toolCallId" in candidate && candidate.toolCallId === toolCallId,
      );
      if (task === undefined) return false;
      return (await session.rpc.tasks.cancel({ id: task.id })).cancelled;
    },
  } satisfies CopilotSdkSession;
}

export const DEFAULT_UTILITY_TIMEOUT_MS = 30_000;
const MCP_DISCOVER_TIMEOUT_MS = 5_000;

function resolvedWithin<A>(work: Promise<A>, timeoutMs: number): Promise<A | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- The SDK wraps this promise outside an Effect runtime.
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function utilityModelId(list: () => Promise<CopilotSdkModelCatalog>) {
  try {
    const { models } = await list();
    return models.find(
      (model) =>
        model.utility === true && (model.policy === undefined || model.policy.state === "enabled"),
    )?.id;
  } catch {
    return undefined;
  }
}

export async function generateCopilotText(
  client: Pick<CopilotClient, "start" | "createSession" | "deleteSession" | "stop">,
  input: {
    readonly cwd: string;
    readonly model: string;
    readonly prompt: string;
    readonly timeoutMs: number;
    readonly investigate?: boolean;
    /** A title needs nothing from the project's instruction files. */
    readonly skipInstructions?: boolean;
    /** Names of the MCP servers a session here would start. */
    readonly mcpServers?: () => Promise<ReadonlyArray<string>>;
  },
  /** When given, a utility model from `list` answers first and `input.model` is the fallback. */
  utility?: {
    readonly list: () => Promise<CopilotSdkModelCatalog>;
    readonly accept: (reply: string) => Promise<boolean>;
    /** Covers the catalog lookup and the reply together. */
    readonly timeoutMs?: number | undefined;
  },
) {
  let disabledServers: ReadonlyArray<string> = [];
  const ask = async (model: string, timeoutMs: number, signal?: AbortSignal) => {
    const session = await client.createSession({
      model,
      workingDirectory: input.cwd,
      // These requests can call no skill or MCP tool, so loading them only costs time and tokens.
      skills: { enabled: false },
      mcp: { disabledServers },
      state: { memory: { enabled: false } },
      ...(input.skipInstructions === true
        ? { instructions: { skipCustomInstructions: true } }
        : {}),
      tools: { availableTools: input.investigate === true ? INVESTIGATION_TOOLS : [] },
      permissions: {
        onRequest: (request) =>
          input.investigate === true
            ? copilotInvestigationDecision(request, input.cwd)
            : { kind: "reject" },
      },
      hooks: {
        // Background requests such as a title would otherwise run the hooks a second time.
        enableRepositoryHooks: false,
        enableHostHooks: false,
        ...(input.investigate === true
          ? {
              handlers: {
                onPreToolUse: (tool) => copilotInvestigationToolDecision(tool, input.cwd),
              },
            }
          : {}),
      },
    });
    const abort = () => {
      void session.abort().catch(() => undefined);
    };
    try {
      if (signal?.aborted) return "";
      signal?.addEventListener("abort", abort, { once: true });
      return (await session.sendAndWait(input.prompt, timeoutMs))?.data.content ?? "";
    } finally {
      signal?.removeEventListener("abort", abort);
      await session.disconnect().catch(() => undefined);
      await client.deleteSession(session.sessionId).catch(() => undefined);
    }
  };
  try {
    await client.start();
    if (input.mcpServers !== undefined) {
      const discovered = await resolvedWithin(input.mcpServers(), MCP_DISCOVER_TIMEOUT_MS);
      if (discovered === undefined)
        throw new Error("Copilot MCP discovery timed out before background generation.");
      disabledServers = discovered;
    }
    if (utility !== undefined) {
      const stageTimeoutMs = utility.timeoutMs ?? DEFAULT_UTILITY_TIMEOUT_MS;
      const stage = new AbortController();
      // Utility models are free but rate limited and weaker, so any failure, unusable reply or
      // stall falls back to the chosen model.
      const utilityReply = async () => {
        const model = await utilityModelId(utility.list);
        if (model === undefined || stage.signal.aborted) return undefined;
        const reply = await ask(
          model,
          Math.min(input.timeoutMs, stageTimeoutMs),
          stage.signal,
        ).catch(() => "");
        return reply.trim() !== "" && (await utility.accept(reply).catch(() => false))
          ? reply
          : undefined;
      };
      const reply = await resolvedWithin(utilityReply(), stageTimeoutMs);
      stage.abort();
      if (reply !== undefined) return reply;
    }
    return await ask(input.model, input.timeoutMs);
  } finally {
    await client.stop();
  }
}

function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) =>
      // Copilot refuses to start with this set outside its own prompt mode.
      value === undefined || key.toUpperCase() === "COPILOT_ASSISTED_APPROVAL"
        ? []
        : [[key, value]],
    ),
  );
}

export const isWindowsShim = (command: string) => /\.(?:cmd|bat|ps1)$/i.test(command);

/** The SDK starts the CLI without a shell, so npm's shim has to become the binary behind it. */
export function copilotWindowsExecutable(
  command: string,
  arch: string,
  exists: (path: string) => boolean = NodeFS.existsSync,
) {
  if (!isWindowsShim(command)) return command;
  const directory = command.slice(0, Math.max(command.lastIndexOf("\\"), command.lastIndexOf("/")));
  // Global npm puts the shim next to `node_modules`; a project install puts it in `.bin`.
  const packageRoot = /\.bin$/i.test(directory)
    ? directory.replace(/[\\/][^\\/]+$/, "")
    : `${directory}\\node_modules`;
  const binary = `@github\\copilot-win32-${arch}\\copilot.exe`;
  return (
    [`${packageRoot}\\@github\\copilot\\node_modules\\${binary}`, `${packageRoot}\\${binary}`].find(
      exists,
    ) ?? command
  );
}

export const copilotLaunchCommand = Effect.fnUntraced(function* (command: string) {
  return (yield* HostProcess.Platform) === "win32"
    ? copilotWindowsExecutable(command, yield* HostProcess.Architecture)
    : command;
});

export function resolveQuotaResetDate(input: {
  readonly entryResetDate: string | undefined;
  readonly snapshotTimestamp: string | undefined;
  readonly accountResetDate: string | undefined;
  readonly nowMs?: number;
}): string | undefined {
  const { entryResetDate, snapshotTimestamp, accountResetDate } = input;
  if (!accountResetDate) return entryResetDate;
  const entryMs = entryResetDate === undefined ? Number.NaN : Date.parse(entryResetDate);
  const accountMs = Date.parse(accountResetDate);
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  // Copilot CLI 1.0.117 maps `timestamp_utc` into `account.getQuota().resetDate`.
  const isStaleOrSnapshot =
    !Number.isFinite(entryMs) ||
    entryResetDate === snapshotTimestamp ||
    (Number.isFinite(accountMs) && entryMs <= nowMs && accountMs > nowMs);
  return isStaleOrSnapshot ? accountResetDate : entryResetDate;
}

export function makeCopilotSdkClient(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv | undefined;
}): CopilotSdkClient {
  const client = new CopilotClient({
    mode: "coding-agent",
    runtime: RuntimeConnection.forSpawnedStdio({
      path: input.command,
      // The SDK starts the runtime in its own mode; `--acp` would select the wrong protocol.
      args: input.args.filter((arg) => arg !== "--acp"),
      // Copilot drops `enableMcpApps` unless this override or its own rollout flag is on.
      env: { ...definedEnvironment(input.env ?? {}), COPILOT_MCP_APPS: "true" },
    }),
  });
  return {
    start: () => client.start(),
    connected: () => {
      try {
        // The getter throws without a connection; the SDK offers no other public way to ask.
        return client.rpc !== undefined;
      } catch {
        return false;
      }
    },
    ping: () => client.ping(),
    authStatus: () => client.getAuthStatus(),
    getQuota: async () => {
      const [quota, currentAuth] = await Promise.all([
        client.rpc.account.getQuota({}),
        client.rpc.account.getCurrentAuth().catch(() => undefined),
      ]);
      const authInfo = currentAuth?.authInfo;
      const copilotUser =
        authInfo !== undefined && "copilotUser" in authInfo ? authInfo.copilotUser : undefined;
      const accountResetDate = copilotUser?.quota_reset_date_utc ?? copilotUser?.quota_reset_date;
      if (!accountResetDate) return quota;
      const quotaSnapshots = Object.fromEntries(
        Object.entries(quota.quotaSnapshots).map(([id, entry]) => {
          if (entry === undefined) return [id, entry];
          const snapshotTimestamp = copilotUser?.quota_snapshots?.[id]?.timestamp_utc;
          const resetDate = resolveQuotaResetDate({
            entryResetDate: entry.resetDate,
            snapshotTimestamp,
            accountResetDate,
          });
          return [id, resetDate === undefined ? entry : { ...entry, resetDate }];
        }),
      );
      return { ...quota, quotaSnapshots };
    },
    serverCommands: async (all) =>
      (await client.rpc.commands.list(all === true ? { includeUnavailable: true } : undefined))
        .commands,
    discoverSkills: async (cwd) =>
      (await client.rpc.skills.discover({ projectPaths: [cwd] })).skills,
    listModels: () => client.rpc.models.list({}),
    savedSandbox: async () => {
      const saved = (await client.rpc.user.settings.get()).settings.sandbox;
      if (saved === undefined || saved.isDefault) return undefined;
      const policy = unknownRecord(saved.value);
      if (policy === undefined || !["boolean", "undefined"].includes(typeof policy.enabled)) {
        throw new Error("Copilot's saved sandbox setting is not valid.");
      }
      const enabled = policy.enabled === true;
      if (enabled) {
        const { supported, reason } = await client.rpc.sandbox.getHostSupport();
        if (!supported) {
          throw new Error(
            `Copilot's sandbox is on in your Copilot settings but cannot run on this computer${reason === undefined ? "" : `: ${reason}`}. Fix that, or run \`copilot\` in a terminal and send \`/sandbox disable\`.`,
          );
        }
      }
      return { ...policy, enabled };
    },
    createSession: async (config) => wrapSession(await client.createSession(config)),
    resumeSession: async (sessionId, config) =>
      wrapSession(await client.resumeSession(sessionId, config)),
    fork: async (sessionId, toEventId) =>
      (
        await client.rpc.sessions.fork({
          sessionId,
          ...(toEventId === undefined ? {} : { toEventId }),
        })
      ).sessionId,
    sessionHistory: async (sessionId) => {
      const events: Array<SessionEvent> = [];
      let cursor: string | undefined;
      do {
        const page = await client.rpc.sessions.readPersistedEvents({
          sessionId,
          direction: "forward",
          max: 1000,
          ...(cursor === undefined ? {} : { cursor }),
        });
        // An expired cursor ends in an empty page, which would pass for the end of the history.
        if (page.cursorStatus !== "ok") throw new Error(`Copilot session ${sessionId} expired.`);
        events.push(...page.events);
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor !== undefined);
      return events;
    },
    generateText: ({ utility, utilityTimeoutMs, ...generateInput }) =>
      generateCopilotText(
        client,
        {
          ...generateInput,
          mcpServers: async () =>
            (await client.rpc.mcp.discover({ workingDirectory: generateInput.cwd })).servers.map(
              (server) => server.name,
            ),
        },
        utility === undefined
          ? undefined
          : {
              list: () => client.rpc.models.list({ includeUtilityModels: true }),
              accept: utility,
              timeoutMs: utilityTimeoutMs,
            },
      ),
    stop: () => client.stop(),
    forceStop: () => client.forceStop(),
  };
}
