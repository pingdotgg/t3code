import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
} from "@t3tools/contracts/orchestrationV2";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { AgentScope } from "@t3tools/shared/AgentScope";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import type { WindowsProcessEnvironment } from "../../process/windowsProcessEnvironment.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import type { ServerConfig } from "../../config.ts";
import * as PortScanner from "../../preview/PortScanner.ts";

export const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
export const CODEX_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CODEX_DRIVER_KIND);

export const codexViewedIdlePolicy = (invalidated: Effect.Effect<void> = Effect.never) => ({
  timeoutMs: 8 * 60 * 1000,
  invalidated,
});

export const CodexProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringDuringCompaction: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: true,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: true,
    canForkSubagentThread: true,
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
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface CodexAppServerClientOpenInput {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
}

export interface CodexWindowsShellProcess {
  /** The native thread whose shell started it. */
  readonly threadId: string;
  readonly pid: number;
  /** The shell that started it has exited, so no command item reports it. */
  readonly detached: boolean;
  /** Its arguments stay out: the shell already expanded any secret in them. */
  readonly name: string;
}

const executableName = (commandLine: string): string => {
  const [, quoted, bare] = /^\s*(?:"([^"]+)"|(\S+))/.exec(commandLine) ?? [];
  return (quoted ?? bare ?? "").split(/[\\/]/).at(-1) ?? "";
};

/**
 * Lists the shell processes in a Windows job, or null when they cannot be read. Reading one blocks
 * the event loop, so each is read once: its thread, parent and program do not change while it runs.
 */
export const makeWindowsShellProcessReader = (jobPids: () => ReadonlyArray<number>) => {
  const known = new Map<
    number,
    { readonly threadId: string | null; readonly parentPid: number; readonly name: string }
  >();
  return (
    readProcesses: (
      pids: ReadonlyArray<number>,
    ) => ReadonlyMap<number, WindowsProcessEnvironment> | null,
  ): ReadonlyArray<CodexWindowsShellProcess> | null => {
    const pids = new Set(jobPids());
    // The app-server is in its own job, so an empty list is a failed query or an ended job.
    if (pids.size === 0) return null;
    for (const pid of known.keys()) if (!pids.has(pid)) known.delete(pid);
    const unread = [...pids].filter((pid) => !known.has(pid));
    if (unread.length > 0) {
      const read = readProcesses(unread);
      if (read === null) return null;
      for (const [pid, { value, parentPid, commandLine }] of read) {
        known.set(pid, { threadId: value, parentPid, name: executableName(commandLine) });
      }
    }
    return [...known].flatMap(([pid, { threadId, parentPid, name }]) =>
      threadId ? [{ threadId, pid, detached: !pids.has(parentPid), name }] : [],
    );
  };
};

export interface CodexAppServerClientFactoryShape {
  readonly open: (input: CodexAppServerClientOpenInput) => Effect.Effect<
    CodexClient.CodexAppServerClient["Service"] & {
      /** Null when the processes cannot be read, which does not mean they ended. */
      readonly windowsShellProcesses?: Effect.Effect<ReadonlyArray<CodexWindowsShellProcess> | null>;
      /** Remembers the running program's file. The inner effect tells whether it is gone since. */
      readonly watchProgram?: Effect.Effect<Effect.Effect<boolean>>;
    },
    ProviderAdapter.ProviderAdapterOpenSessionError,
    Scope.Scope
  >;
}

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryShape
>()("t3/orchestration-v2/Adapters/CodexAdapterSupport/CodexAppServerClientFactory") {}

export type CodexAdapterDriverEnv =
  | CodexAppServerClientFactory
  | Digest.Digest
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | PortScanner.PortDiscovery
  | ServerSettings.ServerSettingsService
  | ServerConfig;

export const layerAppServerClientFactory: Layer.Layer<
  CodexAppServerClientFactory,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const agentScope = yield* AgentScope;
    const portDiscovery = yield* PortScanner.PortDiscovery;

    return CodexAppServerClientFactory.of({
      // `openCodexAppServerClient` owns the `CodexAdapter.open` span.
      open: Effect.fnUntraced(function* (input) {
        const { openCodexAppServerClient } = yield* Effect.tryPromise({
          try: () => import("./CodexAdapter.ts"),
          catch: (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: CODEX_DRIVER_KIND,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        });
        return yield* openCodexAppServerClient(input).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, eventLoggers),
          Effect.provideService(AgentScope, agentScope),
          Effect.provideService(PortScanner.PortDiscovery, portDiscovery),
        );
      }),
    });
  }),
);

export function enabledSkillNames(
  skills: ReadonlyArray<{ readonly name: string; readonly enabled: boolean }>,
): ReadonlySet<string> {
  return new Set(skills.flatMap((skill) => (skill.enabled ? [skill.name] : [])));
}
