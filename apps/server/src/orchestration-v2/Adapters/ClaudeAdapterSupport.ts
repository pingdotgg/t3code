import type {
  ForkSessionOptions,
  ForkSessionResult,
  McpServerStatus as ClaudeMcpServerStatus,
  Options as ClaudeQueryOptions,
  PermissionMode,
  Query as ClaudeQuery,
  SDKMessage,
  SDKUserMessage,
  Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ClaudeSettings,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { isProcessAlive } from "../../serverRuntimeState.ts";
import type * as PortScanner from "../../preview/PortScanner.ts";
import { claudeLaunchArgParseOptions } from "../../provider/Drivers/ClaudeSkills.ts";
import type * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");
/** The query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";
export const CLAUDE_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_PROVIDER);

export const ClaudeProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    // A "next" steer waits in Claude Code until the compaction ends, then joins the same turn.
    activeSteeringDuringCompaction: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
    supportsBackgroundWait: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export type ClaudeFlagSettings = Parameters<ClaudeQuery["applyFlagSettings"]>[0];

export interface ClaudePermissionRule {
  readonly behavior: "allow" | "deny" | "ask";
  readonly rule: string;
  readonly notInEffect?: boolean | undefined;
}

export type ClaudeAgentSdkThreadIdentity =
  | {
      readonly sessionId: string;
      readonly resume?: never;
    }
  | {
      readonly sessionId?: never;
      readonly resume: string;
    };

export type ClaudeAgentSdkQueryOptions = Omit<
  ClaudeQueryOptions,
  "maxTurns" | "model" | "permissionMode" | "resume" | "sessionId" | "tools"
> & {
  readonly model: string;
  readonly tools: NonNullable<ClaudeQueryOptions["tools"]>;
  readonly permissionMode: NonNullable<ClaudeQueryOptions["permissionMode"]>;
} & ClaudeAgentSdkThreadIdentity;

export interface ClaudeAgentSdkQueryOpenInput {
  readonly forgetMcpTimeouts?: () => void;
  readonly retryMcpInBackground?: (name: string) => boolean;
  readonly mcpSession?: McpProviderSessionConfig | undefined;
  readonly resume?: true;
  /** A helper process beside the thread's agent: Force stop and OOM reports keep the agent's. */
  readonly untracked?: true;
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  /** Reports the step the CLI is on before the turn can start, such as `mcp`; `undefined` ends it. */
  readonly onStartupPhase?: (phase: string | undefined) => Effect.Effect<void>;
}

export interface ClaudeAgentSdkQuerySession {
  readonly messages: Stream.Stream<SDKMessage, ClaudeAgentSdkQueryRunnerError>;
  readonly offer: (
    message: SDKUserMessage,
    onQueued?: () => void,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setModel: (model: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly applyFlagSettings: (
    settings: ClaudeFlagSettings,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setPermissionMode: (
    mode: PermissionMode,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly renameSession: (title: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly stopTask: (taskId: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly backgroundTasks: (
    toolUseId: string,
  ) => Effect.Effect<boolean, ClaudeAgentSdkQueryRunnerError>;
  readonly lostStdioRoute?: () => boolean;
  readonly retriedMcpServers?: ReadonlyArray<string>;
  readonly failedStdio?: () => ReadonlyArray<string>;
  readonly mcpServerStatus: Effect.Effect<
    ReadonlyArray<ClaudeMcpServerStatus>,
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly readMcpResource: (input: {
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<
    { readonly contents: ReadonlyArray<unknown> },
    ClaudeAgentSdkQueryRunnerError
  >;
  /** Starts an MCP server's sign-in. The CLI never opens a browser; null means none is needed. */
  readonly mcpAuthenticate: (
    server: string,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  /** Finishes it with the address the browser was sent to; the CLI checks its state. */
  readonly mcpSubmitOAuthCallbackUrl: (input: {
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly reconnectMcpServer: (
    server: string,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Runs an MCP tool without a model turn and returns the server's raw `CallToolResult`. */
  readonly callMcpTool: (input: {
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<unknown, ClaudeAgentSdkQueryRunnerError>;
  /** Where Claude auto-compacts this session, or undefined with auto-compaction off. */
  readonly autoCompactThreshold?: Effect.Effect<number | undefined, ClaudeAgentSdkQueryRunnerError>;
  readonly claimBackgroundCompaction?: Effect.Effect<boolean>;
  readonly listPermissionRules: Effect.Effect<
    ReadonlyArray<ClaudePermissionRule>,
    ClaudeAgentSdkQueryRunnerError
  >;
  /** Stops the turn. The close that ends the Stop is not waited for when the session reopens. */
  readonly interrupt: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Ends a Stop that leaves the CLI open, so a reopened session waits for a later close again. */
  readonly keepAfterStop: Effect.Effect<void>;
  /**
   * Whether a process the CLI started at `since` or later still runs, such as a job a Bash call
   * detached or a worker an MCP server started. Only closing the CLI ends it. True when unknown.
   */
  readonly jobsRunSince: (since: DateTime.Utc) => Effect.Effect<boolean>;
  readonly close: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Completes once the CLI process has exited, after its last transcript write. */
  readonly exited?: Effect.Effect<void>;
  /**
   * Whether a server the thread's agent started, such as a dev server or a database, is listening.
   * Closing this process ends it. Scans the host's ports, so ask only before closing.
   */
  readonly hasListeningServer: Effect.Effect<boolean>;
  /** User MCP servers left out after Claude never finished registering them. */
  readonly unavailableMcpServers?: ReadonlyArray<string>;
}

export class ClaudeAgentSdkQueryRunnerError extends Schema.TaggedError<ClaudeAgentSdkQueryRunnerError>()(
  "ClaudeAgentSdkQueryRunnerError",
  {
    method: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Claude Agent SDK query failed.";
  }
}

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<ClaudeSettingsLaunchArgError>()(
  "ClaudeSettingsLaunchArgError",
  {
    path: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

export interface ClaudeAgentSdkSessionForkInput {
  readonly sessionId: string;
  readonly options: ForkSessionOptions;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface ClaudeAgentSdkSubagentLookupInput {
  readonly sessionId: string;
  readonly agentId: string;
  readonly dir: string | null;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface ClaudeAgentSdkQueryRunnerShape {
  readonly allocateSessionId: Effect.Effect<string, ClaudeAgentSdkQueryRunnerError>;
  readonly open: (
    input: ClaudeAgentSdkQueryOpenInput,
  ) => Effect.Effect<ClaudeAgentSdkQuerySession, ClaudeAgentSdkQueryRunnerError>;
  readonly forkSession: (
    input: ClaudeAgentSdkSessionForkInput,
  ) => Effect.Effect<
    ForkSessionResult & { readonly headMessageId?: string },
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly subagentLaunchToolUseId: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  /** The model a subagent's transcript says it ran on. */
  readonly subagentModel: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  readonly assertComplete: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
}

export class ClaudeAgentSdkQueryRunner extends Context.Service<
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerShape
>()("t3/orchestration-v2/Adapters/ClaudeAdapterSupport/ClaudeAgentSdkQueryRunner") {}

export type ClaudeQueryRunnerLayerEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers;

export type ClaudeAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | ClaudeAgentSdkQueryRunner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderInstallationGate.ProviderInstallationGate
  | ServerConfig.ServerConfig;

// Claude Code’s MCP_DISCOVERY_CACHE_MAX_STALE_S default.
export const catalogMaxAgeMs = 4 * 60 * 60_000;

// Session settings may outlive the catalog TTL. Another server may share this directory.
export const liveClaudeSettings = new Set<string>();

const cleanClaudeCatalogs = Effect.fn("ClaudeAdapter.cleanCatalogs")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cutoff = (yield* Clock.currentTimeMillis) - catalogMaxAgeMs;
    for (const name of yield* fs.readDirectory(directory)) {
      const file = path.join(directory, name);
      const owner = /^settings-(\d+)-[a-f0-9-]{36}\.json$/.exec(name);
      if (owner) {
        const pid = Number(owner[1]);
        if (pid === process.pid ? !liveClaudeSettings.has(file) : !isProcessAlive(pid))
          yield* fs.remove(file).pipe(Effect.ignore);
        continue;
      }
      if (!/^[a-f0-9]{64}(?:\.(?:stale|[a-f0-9-]{36}))?$/.test(name)) continue;
      const stat = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => undefined));
      if (stat && Option.isSome(stat.mtime) && stat.mtime.value.getTime() <= cutoff)
        yield* fs.remove(file).pipe(Effect.ignore);
    }
  },
  (effect) => Effect.ignore(effect),
);

export const layerQueryRunner: Layer.Layer<
  ClaudeAgentSdkQueryRunner,
  never,
  ClaudeQueryRunnerLayerEnv
> = Layer.effect(
  ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const services = yield* Effect.context<ClaudeQueryRunnerLayerEnv>();
    const state = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isSome(state)) {
      const path = yield* Path.Path;
      yield* cleanClaudeCatalogs(path.join(state.value.stateDir, "mcp-catalogs")).pipe(
        Effect.repeat(Schedule.spaced("15 minutes")),
        Effect.forkScoped,
      );
    }
    let loaded: ClaudeAgentSdkQueryRunnerShape | undefined;

    const cache = yield* Cache.makeWith(
      (_key: "runner") =>
        Effect.tryPromise({
          try: () => import("./ClaudeAdapter.ts"),
          catch: (cause) => new ClaudeAgentSdkQueryRunnerError({ cause, method: "load" }),
        }).pipe(
          Effect.flatMap(({ makeClaudeQueryRunner }) =>
            // The layer's own context, as an eager build had: merging would keep the first caller's span.
            makeClaudeQueryRunner().pipe(Effect.setContext(services)),
          ),
          Effect.tap((runner) =>
            Effect.sync(() => {
              loaded = runner;
            }),
          ),
        ),
      {
        capacity: 1,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );

    const getRunner = Cache.get(cache, "runner");

    return ClaudeAgentSdkQueryRunner.of({
      // The loaded runner owns the `ClaudeAgentSdkQueryRunner.*` spans.
      allocateSessionId: Effect.flatMap(getRunner, (runner) => runner.allocateSessionId),
      open: Effect.fnUntraced(function* (input) {
        const runner = yield* getRunner;
        return yield* runner.open(input);
      }),
      forkSession: Effect.fnUntraced(function* (input) {
        const runner = yield* getRunner;
        return yield* runner.forkSession(input);
      }),
      subagentLaunchToolUseId: Effect.fnUntraced(function* (input) {
        const runner = yield* getRunner;
        return yield* runner.subagentLaunchToolUseId(input);
      }),
      subagentModel: Effect.fnUntraced(function* (input) {
        const runner = yield* getRunner;
        return yield* runner.subagentModel(input);
      }),
      assertComplete: Effect.suspend(() => (loaded ? loaded.assertComplete : Effect.void)),
    });
  }),
);

const decodeClaudeLaunchArgSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Reads the --settings launch argument: a value starting with a brace is inline
 * JSON, anything else is a file path that expands a leading ~ and is otherwise
 * relative to the thread's cwd (the project or its worktree).
 * makeClaudeQueryOptions merges the result beneath T3's own settings.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeAdapter.readLaunchArgSettings")(
  function* (input: {
    readonly settings: ClaudeSettings | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (input.settings === undefined) return undefined;
    const value = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags
      .settings;
    if (value === undefined) return undefined;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
    // The CLI also wants a closing brace, but then malformed JSON, secrets included, would
    // become the file path in the error message.
    if (trimmed.startsWith("{")) {
      return (yield* decodeClaudeLaunchArgSettings(trimmed).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
      )) as ClaudeSdkSettings;
    }
    const filePath = input.path.resolve(
      input.cwd ?? ".",
      expandHomePath(trimmed, yield* HostProcess.HomeDirectory),
    );
    return (yield* input.fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeLaunchArgSettings),
      Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
    )) as ClaudeSdkSettings;
  },
);
