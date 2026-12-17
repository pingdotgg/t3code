import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type CodexSettings,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { AgentScope } from "@t3tools/shared/AgentScope";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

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

// Codex keeps an unsubscribed thread's writer lock until its idle sweep closes it,
// about a minute later, so another account resuming it right away is refused.
const CODEX_THREAD_RELEASE_TIMEOUT = Duration.seconds(90);

export interface CodexThreadReleases {
  readonly begin: (nativeThreadId: string) => Effect.Effect<void>;
  readonly finish: (nativeThreadId: string) => Effect.Effect<void>;
  /** Waits for a release this server started; false when there is none or it timed out. */
  readonly awaitRelease: (nativeThreadId: string) => Effect.Effect<boolean>;
}

export const makeCodexThreadReleases = Clock.clockWith((clock) =>
  Effect.sync((): CodexThreadReleases => {
    const releases = new Map<string, Deferred.Deferred<void>>();
    // Keep close-before-resume evidence briefly, including idle unloads never resumed here.
    const completedAt = new Map<string, number>();
    const pruneCompleted = () => {
      const cutoff =
        clock.currentTimeMillisUnsafe() - Duration.toMillis(CODEX_THREAD_RELEASE_TIMEOUT);
      for (const [nativeThreadId, at] of completedAt) {
        if (at > cutoff) break;
        completedAt.delete(nativeThreadId);
        releases.delete(nativeThreadId);
      }
    };
    return {
      begin: (nativeThreadId) =>
        Effect.sync(() => {
          pruneCompleted();
          const current = releases.get(nativeThreadId);
          if (current === undefined || Deferred.isDoneUnsafe(current)) {
            completedAt.delete(nativeThreadId);
            releases.set(nativeThreadId, Deferred.makeUnsafe());
          }
        }),
      finish: (nativeThreadId) =>
        Effect.suspend(() => {
          const release = releases.get(nativeThreadId);
          if (release === undefined) return Effect.void;
          if (!completedAt.has(nativeThreadId)) {
            completedAt.set(nativeThreadId, clock.currentTimeMillisUnsafe());
          }
          return Deferred.succeed(release, undefined);
        }),
      awaitRelease: (nativeThreadId) =>
        Effect.suspend(() => {
          pruneCompleted();
          const release = releases.get(nativeThreadId);
          return release === undefined
            ? Effect.succeed(false)
            : Deferred.await(release).pipe(
                Effect.timeoutOption(CODEX_THREAD_RELEASE_TIMEOUT),
                Effect.map(Option.isSome),
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (releases.get(nativeThreadId) !== release) return;
                    releases.delete(nativeThreadId);
                    completedAt.delete(nativeThreadId);
                  }),
                ),
              );
        }),
    };
  }),
);

export interface CodexAppServerClientFactoryShape {
  readonly threadReleases?: CodexThreadReleases;
  readonly open: (input: CodexAppServerClientOpenInput) => Effect.Effect<
    CodexClient.CodexAppServerClient["Service"] & {
      readonly windowsShellThreads?: Effect.Effect<ReadonlyArray<string>>;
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
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const agentScope = yield* AgentScope;
    const portDiscovery = yield* PortScanner.PortDiscovery;

    return CodexAppServerClientFactory.of({
      threadReleases: yield* makeCodexThreadReleases,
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
          Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, eventLoggers),
          Effect.provideService(AgentScope, agentScope),
          Effect.provideService(PortScanner.PortDiscovery, portDiscovery),
        );
      }),
    });
  }),
);
