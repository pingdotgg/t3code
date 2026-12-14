// oxlint-disable effecttsgo/node-builtin-import -- Writes optional benchmark reports and JSON artifacts in Node.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ServerConfig,
  SourceControlProviderKind,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type IssueRef,
  type IssueSummariesInput,
  type IssueSummary,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2Command,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type PullRequestRef,
  type PullRequestRefreshSignal,
  type PullRequestSubscribeRefreshesInput,
  type PullRequestSummary,
  type ReviewDiffPreviewInput,
  type ServerConfig as ServerConfigType,
  type ServerLifecycleStreamEvent,
} from "@t3tools/contracts";
import { MAX_SOCKET_ACK_WINDOW } from "@t3tools/shared/socketFrameParts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  revertThreadCheckpoint,
  stopThreadSession,
  type VisitThreadInput,
} from "../operations/commands.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { createIssueEnvironmentAtoms } from "./issues.ts";
import { createLinkedPullRequestSummaryAtomFamily } from "./pullRequests.ts";
import * as PullRequestRefreshes from "./pullRequestRefreshes.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import { makeThreadOpenLedger } from "./threadSearch.ts";
import { createThreadVisitTracker } from "./threadVisits.ts";

interface ClientWireEfficiencyMetric {
  readonly id: string;
  readonly label: string;
  readonly unit: "count" | "bytes";
  readonly observed: number;
  readonly ceiling: number;
}

interface ClientWireEfficiencyResult {
  readonly schemaVersion: 1;
  readonly metrics: ReadonlyArray<ClientWireEfficiencyMetric>;
}

const CLIENT_WIRE_CEILINGS = {
  "lifecycle-subscriptions-on-connect": 3,
  "diff-patch-refetches-on-unchanged-preview": 5,
  "command-unbounded-projection-prefetches": 2,
  "ws-client-acks-per-50-chunks": 50,
  "ws-client-ack-payload-bytes-per-50-chunks": 1_550,
  "thread-visit-dispatches-per-60s-stream": 7,
  "pr-unrelated-refresh-refetches": 0,
  "gitlab-linked-issue-reads": 2,
} as const;

const CLIENT_WIRE_REPORT_PATH_ENV = "T3CODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH";
const CLIENT_WIRE_RESULT_PATH_ENV = "T3CODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH";

const ENV_ID = EnvironmentId.make("environment-wire-efficiency");
const PROJECT_ID = ProjectId.make("project-wire-efficiency");
const TARGET = new PrimaryConnectionTarget({
  environmentId: ENV_ID,
  label: "Wire efficiency environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws?wsTicket=wire-efficiency",
  httpAuthorization: null,
  target: TARGET,
};

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const BASE_SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId: ENV_ID,
    label: TARGET.label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
      wsAckWindow: MAX_SOCKET_ACK_WINDOW,
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/wire-efficiency",
  keybindingsConfigPath: "/workspace/wire-efficiency/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};

const ENCODED_SERVER_CONFIG = Schema.encodeSync(ServerConfig)(BASE_SERVER_CONFIG);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const RpcRequestSchema = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  payload: Schema.Unknown,
  tag: Schema.String,
});
const isRpcRequest = Schema.is(RpcRequestSchema);

const layerTestRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

const NOOP_CACHE_STORE = Persistence.EnvironmentCacheStore.of({
  loadShell: () => Effect.succeedNone,
  saveShell: () => Effect.void,
  loadThread: () => Effect.succeedNone,
  saveThread: () => Effect.void,
  removeThread: () => Effect.void,
  loadServerConfig: () => Effect.succeedNone,
  saveServerConfig: () => Effect.void,
  loadVcsRefs: () => Effect.succeedNone,
  saveVcsRefs: () => Effect.void,
  removeVcsRefs: () => Effect.void,
  clearVcsRefs: () => Effect.void,
  clear: () => Effect.void,
});

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function formatMetricValue(value: number, unit: "count" | "bytes"): string {
  if (unit === "count") return value.toLocaleString("en-US");
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value.toLocaleString("en-US")} B`;
}

function formatClientWireReportMarkdown(result: ClientWireEfficiencyResult): string {
  const lines = [
    "### Client wire efficiency",
    "",
    "| Metric | Observed | Ceiling | Headroom | Status |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  for (const metric of result.metrics) {
    const ok = metric.observed <= metric.ceiling;
    const headroom = metric.ceiling - metric.observed;
    lines.push(
      `| ${metric.label} | ${formatMetricValue(metric.observed, metric.unit)} | ${formatMetricValue(metric.ceiling, metric.unit)} | ${headroom >= 0 ? "+" : "-"}${formatMetricValue(Math.abs(headroom), metric.unit)} | ${ok ? "PASS" : "FAIL"} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function emitClientWireReport(result: ClientWireEfficiencyResult): void {
  const markdown = formatClientWireReportMarkdown(result);
  // oxlint-disable-next-line effecttsgo/global-console -- Benchmark output prints directly to test stdout.
  console.log(markdown);

  const reportPath = process.env[CLIENT_WIRE_REPORT_PATH_ENV];
  if (reportPath) {
    NodeFS.mkdirSync(NodePath.dirname(reportPath), { recursive: true });
    NodeFS.writeFileSync(reportPath, markdown, "utf8");
  }
  const resultPath = process.env[CLIENT_WIRE_RESULT_PATH_ENV];
  if (resultPath) {
    NodeFS.mkdirSync(NodePath.dirname(resultPath), { recursive: true });
    NodeFS.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
}

const makeRpcRuntime = Effect.fn("WireEfficiency.makeRpcRuntime")(function* (
  client: WsRpcProtocolClient,
) {
  const rpcSession: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed(BASE_SERVER_CONFIG),
    subscribeServerConfig: (input = {}) => client[WS_METHODS.subscribeServerConfig](input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisorState = yield* SubscriptionRef.make(CONNECTED_STATE);
  const supervisorSession = yield* SubscriptionRef.make(Option.some(rpcSession));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map([[ENV_ID, { target: TARGET, profile: Option.none(), enabled: true }]]),
  );
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    run,
    runStream,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    EnvironmentServers.layer({}).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          PullRequestRefreshes.layer.pipe(
            Layer.provide(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            ),
          ),
          Layer.succeed(Persistence.EnvironmentCacheStore, NOOP_CACHE_STORE),
          Layer.succeed(EnvironmentQueryStore, null),
        ),
      ),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
    Effect.sync(() => reg.dispose()),
  );
  return { runtime, registry, supervisor };
});

const readAtomValue = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const readStreamAtomValue = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => AtomRegistry.getResult(registry, atom).pipe(Effect.tap(() => Effect.yieldNow));

// 1. Duplicate subscribeServerLifecycle streams opened on connect.
const measureLifecycleSubscriptionsOnConnect = Effect.fn(
  "WireEfficiency.measureLifecycleSubscriptionsOnConnect",
)(function* () {
  let lifecycleSubscriptions = 0;
  const events: ReadonlyArray<ServerLifecycleStreamEvent> = [
    {
      version: 1,
      sequence: 1,
      type: "welcome",
      payload: {
        environment: BASE_SERVER_CONFIG.environment,
        cwd: "/workspace/wire-efficiency",
        projectName: "wire-efficiency",
      },
    },
    {
      version: 1,
      sequence: 2,
      type: "ready",
      payload: {
        at: "2026-06-20T00:00:00.000Z",
        environment: BASE_SERVER_CONFIG.environment,
        updateOutcome: {
          id: "update-1",
          fromVersion: "0.0.1",
          targetVersion: "0.0.2",
          status: "committed",
        },
      },
    },
    {
      version: 1,
      sequence: 3,
      type: "legacyThreadMigration",
      payload: {
        status: "complete",
        totalThreadCount: 0,
      },
    },
  ];
  const client = {
    [WS_METHODS.subscribeServerLifecycle]: () =>
      Stream.unwrap(
        Effect.sync(() => {
          lifecycleSubscriptions += 1;
          return Stream.concat(Stream.fromIterable(events), Stream.never);
        }),
      ),
  } as unknown as WsRpcProtocolClient;

  const { runtime, registry } = yield* makeRpcRuntime(client);
  const initialConfigAtom = Atom.make<ServerConfigType | null>(BASE_SERVER_CONFIG);
  const serverAtoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => initialConfigAtom,
  });

  const welcomeAtom = serverAtoms.welcome({ environmentId: ENV_ID, input: {} });
  const updateOutcomeAtom = serverAtoms.updateOutcome({ environmentId: ENV_ID, input: {} });
  const migrationAtom = serverAtoms.legacyThreadMigration({ environmentId: ENV_ID, input: {} });

  const unmounts = [
    registry.mount(welcomeAtom),
    registry.mount(updateOutcomeAtom),
    registry.mount(migrationAtom),
  ];
  yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((unmount) => unmount())));

  const [welcome, outcome, migration] = yield* Effect.all([
    readStreamAtomValue(registry, welcomeAtom),
    readStreamAtomValue(registry, updateOutcomeAtom),
    readStreamAtomValue(registry, migrationAtom),
  ]);
  expect(welcome?.projectName).toBe("wire-efficiency");
  expect(outcome.id).toBe("update-1");
  expect(migration.status).toBe("complete");

  return lifecycleSubscriptions;
});

// 2. Diff file patch refetches triggered by unchanged preview generatedAt bumps.
const measureDiffPatchRefetchesOnUnchangedPreview = Effect.fn(
  "WireEfficiency.measureDiffPatchRefetchesOnUnchangedPreview",
)(function* () {
  let now = 0;
  using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
  const filePaths = Array.from({ length: 5 }, (_, index) => `src/module-${index}.ts`);
  let previewReads = 0;
  let patchReads = 0;

  const client = {
    [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
      Effect.sync(() => {
        if (input.file) {
          patchReads += 1;
        } else {
          previewReads += 1;
        }
        return {
          cwd: input.cwd,
          generatedAt: DateTime.makeUnsafe(previewReads),
          sources: [
            {
              id: "working-tree",
              kind: "working-tree" as const,
              title: "Uncommitted",
              baseRef: "HEAD",
              headRef: null,
              diff: input.file ? `--- a/${input.file.path}\n+++ b/${input.file.path}\n+ok\n` : "",
              diffHash: "unchanged-working-tree-hash",
              truncated: false,
              patchesDeferred: input.file === undefined,
              files: filePaths.map((path) => ({
                path,
                previousPath: null,
                additions: 1,
                deletions: 0,
              })),
            },
          ],
        };
      }),
  } as unknown as WsRpcProtocolClient;

  const { runtime, registry } = yield* makeRpcRuntime(client);
  const review = createReviewEnvironmentAtoms(runtime);
  const previewInput = {
    cwd: "/workspace/wire-efficiency",
    sourceKind: "working-tree",
    metadataOnly: true,
  } as const;
  const previewAtom = review.diffPreview({ environmentId: ENV_ID, input: previewInput });
  const patchAtoms = filePaths.map((path) =>
    review.diffFilePatch({
      environmentId: ENV_ID,
      input: {
        request: {
          cwd: "/workspace/wire-efficiency",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path, previousPath: null },
        },
        cacheKey: path,
        preview: previewInput,
      },
    }),
  );

  const unmounts = [registry.mount(previewAtom)];
  yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((unmount) => unmount())));

  // Clients list patches from the loaded preview, so they mount once it settles.
  const initialPreview = yield* readAtomValue(registry, previewAtom);
  unmounts.push(...patchAtoms.map((atom) => registry.mount(atom)));
  yield* Effect.forEach(patchAtoms, (atom) => readAtomValue(registry, atom));
  expect(patchReads).toBe(filePaths.length);

  // Revalidate preview later: diffHash and files are unchanged, only generatedAt advances.
  now = 1_000;
  const patchReadsBeforeRefresh = patchReads;
  registry.refresh(previewAtom);
  const refreshedPreview = yield* readAtomValue(registry, previewAtom);
  expect(refreshedPreview.generatedAt).not.toEqual(initialPreview.generatedAt);
  expect(refreshedPreview.sources[0]?.diffHash).toBe(initialPreview.sources[0]?.diffHash);
  yield* Effect.forEach(patchAtoms, (atom) => readAtomValue(registry, atom));

  return patchReads - patchReadsBeforeRefresh;
});

// 3 & 4. Full-projection prefetches issued by stopThreadSession and revertThreadCheckpoint.
function makeRichCommandProjection(): OrchestrationV2ThreadProjection {
  const scopeId = CheckpointScopeId.make("scope-root");
  const checkpointId = CheckpointId.make("cp-1");
  const sessionId = ProviderSessionId.make("session-1");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const nodeId = NodeId.make("node-root");

  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = Array.from(
    { length: 60 },
    (_, index) => {
      const item: OrchestrationV2TurnItem = {
        id: TurnItemId.make(`cmd-item-${index}`),
        type: "command_execution",
        threadId: v2ThreadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: `Command ${index}`,
        input: `vp test run suite-${index}.test.ts`,
        output: `output-${index}-`.repeat(512),
        exitCode: 0,
        startedAt: v2Now,
        completedAt: v2Now,
        updatedAt: v2Now,
      };
      return {
        position: index,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      };
    },
  );

  const checkpointScope: OrchestrationV2CheckpointScope = {
    id: scopeId,
    threadId: v2ThreadId,
    runId: null,
    nodeId,
    parentScopeId: null,
    providerThreadId: null,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: "/workspace/wire-efficiency",
    createdAt: v2Now,
  };
  const checkpoint: OrchestrationV2Checkpoint = {
    id: checkpointId,
    threadId: v2ThreadId,
    scopeId,
    runId: null,
    nodeId,
    parentCheckpointId: null,
    ordinalWithinScope: 1,
    appRunOrdinal: 1,
    ref: CheckpointRef.make("refs/t3/checkpoints/cp-1"),
    status: "ready",
    files: Array.from({ length: 12 }, (_, index) => ({
      path: `src/changed-${index}.ts`,
      kind: "modified" as const,
      additions: 12,
      deletions: 4,
    })),
    capturedAt: v2Now,
  };
  const capabilities: OrchestrationV2ProviderCapabilities = {
    sessions: {
      supportsMultipleProviderThreadsPerSession: false,
      supportsModelSwitchInSession: false,
      supportsProviderSwitchingViaHandoff: true,
      supportsRuntimeModeSwitchInSession: false,
      pendingRequestsSurviveRestart: false,
    },
    threads: {
      canCreateEmptyThread: true,
      canReadThreadSnapshot: false,
      canRollbackThread: true,
      canForkThread: false,
      canForkFromTurn: false,
      canForkFromSubagentThread: false,
      exposesNativeThreadId: true,
    },
    turns: {
      exposesNativeTurnId: false,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
      supportsInterrupt: true,
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: true,
      supportsQueuedMessages: true,
      terminalStatusQuality: "strong",
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
      streamsPlanText: false,
      emitsMessageCompleted: true,
    },
    tools: {
      exposesToolItemIds: true,
      emitsToolStarted: true,
      emitsToolCompleted: true,
      emitsToolOutput: true,
      supportsMcpTools: false,
      supportsDynamicToolCallbacks: false,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileReadApproval: true,
      supportsFileChangeApproval: true,
      supportsApplyPatchApproval: false,
      approvalsHaveNativeRequestIds: false,
      approvalCallbacksAreLiveOnly: true,
      approvalsCanOriginateFromSubagents: false,
    },
    planning: {
      emitsPlanUpdated: true,
      emitsTodoList: true,
      emitsProposedPlan: false,
      supportsStructuredQuestions: true,
      planDeltasHaveItemIds: false,
    },
    subagents: {
      supportsSubagents: false,
      exposesSubagentThreadIds: false,
      emitsSubagentLifecycle: false,
      canWaitForSubagents: false,
      canCloseSubagents: false,
      canForkSubagentThread: false,
    },
    context: {
      acceptsSystemContext: false,
      acceptsDeveloperContext: false,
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
      nativeItemIds: "weak",
      nativeRequestIds: "weak",
    },
    runtimePolicy: { enforcement: "native" },
  };
  const providerSession: OrchestrationV2ProviderSession = {
    id: sessionId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    status: "ready",
    cwd: "/workspace/wire-efficiency",
    model: "gpt-5.4",
    capabilities,
    extensionStatuses: [],
    createdAt: v2Now,
    updatedAt: v2Now,
    lastError: null,
  };

  return {
    ...v2Projection,
    providerSessions: [providerSession],
    checkpointScopes: [checkpointScope],
    checkpoints: [checkpoint],
    turnItems: visibleTurnItems.map((row) => row.item),
    visibleTurnItems,
  };
}

const measureCommandProjectionPrefetches = Effect.fn(
  "WireEfficiency.measureCommandProjectionPrefetches",
)(function* () {
  const fullProjection = makeRichCommandProjection();
  let projectionPrefetches = 0;
  const dispatched: OrchestrationV2Command[] = [];

  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: () =>
      Effect.sync(() => {
        projectionPrefetches += 1;
        return fullProjection;
      }),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: dispatched.length };
      }),
  } as unknown as WsRpcProtocolClient;

  const { supervisor } = yield* makeRpcRuntime(client);
  yield* stopThreadSession({
    commandId: CommandId.make("cmd-stop-session"),
    threadId: v2ThreadId,
  }).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provide(layerTestRandom),
  );
  yield* revertThreadCheckpoint({
    commandId: CommandId.make("cmd-revert-checkpoint"),
    threadId: v2ThreadId,
    turnCount: 1,
  }).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provide(layerTestRandom),
  );

  expect(dispatched.map((cmd) => cmd.type)).toEqual([
    "provider-session.detach",
    "checkpoint.rollback",
  ]);
  return projectionPrefetches;
});

// 5 & 6. Client WebSocket Ack frames and TX bytes per 50 inbound stream chunks.
type SocketEventType = "open" | "message" | "close" | "error";
type SocketEvent = {
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
  readonly type: SocketEventType;
};
type SocketListener = (event: SocketEvent) => void;

interface RecordedSocketFrame {
  readonly raw: string | Uint8Array;
  readonly byteLength: number;
}

class MeasuringTestWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MeasuringTestWebSocket.CONNECTING;
  readonly sent: RecordedSocketFrame[] = [];
  readonly url: string;
  readonly sentChanges: Queue.Queue<void>;
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();

  constructor(url: string, sentChanges: Queue.Queue<void>) {
    this.url = url;
    this.sentChanges = sentChanges;
  }

  addEventListener(type: SocketEventType, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array | ArrayBuffer) {
    if (typeof data === "string") {
      this.sent.push({ raw: data, byteLength: utf8Bytes(data) });
    } else if (data instanceof Uint8Array) {
      this.sent.push({ raw: data, byteLength: data.byteLength });
    } else {
      const bytes = new Uint8Array(data);
      this.sent.push({ raw: bytes, byteLength: bytes.byteLength });
    }
    Queue.offerUnsafe(this.sentChanges, undefined);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === MeasuringTestWebSocket.CLOSED) return;
    this.readyState = MeasuringTestWebSocket.CLOSED;
    this.emit("close", { code, reason, type: "close" });
  }

  open() {
    this.readyState = MeasuringTestWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: string) {
    this.emit("message", { data, type: "message" });
  }

  private emit(type: SocketEventType, event: SocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const awaitSocketRequest = Effect.fn("WireEfficiency.awaitSocketRequest")(function* (
  socket: MeasuringTestWebSocket,
  tag: string,
) {
  for (;;) {
    for (const frame of socket.sent) {
      if (typeof frame.raw !== "string") continue;
      const decoded = decodeJson(frame.raw);
      if (isRpcRequest(decoded) && decoded.tag === tag) {
        return decoded;
      }
    }
    yield* Queue.take(socket.sentChanges);
  }
});

const measureClientStreamAcks = Effect.fn("WireEfficiency.measureClientStreamAcks")(function* () {
  const sentChanges = yield* Queue.unbounded<void>();
  const socketsQueue = yield* Queue.unbounded<MeasuringTestWebSocket>();
  const layerConstructor = Layer.succeed(Socket.WebSocketConstructor, (url) => {
    const socket = new MeasuringTestWebSocket(url, sentChanges);
    Queue.offerUnsafe(socketsQueue, socket);
    return socket as unknown as globalThis.WebSocket;
  });
  const factory = yield* RpcSession.RpcSessionFactory.pipe(
    Effect.provide(RpcSession.layer({}).pipe(Layer.provide(layerConstructor))),
  );
  const session = yield* factory.connect(PREPARED);
  const readyFiber = yield* Effect.forkChild(session.ready);
  const socket = yield* Queue.take(socketsQueue);
  socket.open();

  const configRequest = yield* awaitSocketRequest(socket, WS_METHODS.subscribeServerConfig);
  socket.serverMessage(
    encodeJson({
      _tag: "Chunk",
      requestId: configRequest.id,
      values: [{ version: 1, type: "snapshot", config: ENCODED_SERVER_CONFIG }],
    }),
  );
  yield* Fiber.join(readyFiber);

  const received = yield* Queue.unbounded<number>();
  const streamFiber = yield* session.client[WS_METHODS.pullRequestsSubscribeRefreshes]({}).pipe(
    Stream.runForEach((value) => Queue.offer(received, value as number)),
    Effect.forkChild,
  );
  const streamRequest = yield* awaitSocketRequest(
    socket,
    WS_METHODS.pullRequestsSubscribeRefreshes,
  );
  const sentIndexBeforeChunks = socket.sent.length;

  for (let index = 1; index <= 50; index += 1) {
    socket.serverMessage(
      encodeJson({
        _tag: "Chunk",
        requestId: streamRequest.id,
        values: [index],
      }),
    );
    const value = yield* Queue.take(received);
    expect(value).toBe(index);
  }
  // End the stream from the server so RpcClient's sequential inbound loop flushes the final Ack before Exit ends the queue.
  socket.serverMessage(
    encodeJson({
      _tag: "Exit",
      requestId: streamRequest.id,
      exit: { _tag: "Success", value: null },
    }),
  );
  yield* Fiber.join(streamFiber);

  let ackFrames = 0;
  let ackPayloadBytes = 0;
  for (const frame of socket.sent.slice(sentIndexBeforeChunks)) {
    if (typeof frame.raw !== "string") continue;
    const parsed = decodeJson(frame.raw) as {
      readonly _tag?: string;
      readonly requestId?: unknown;
    };
    if (parsed._tag === "Ack" && parsed.requestId === streamRequest.id) {
      ackFrames += 1;
      ackPayloadBytes += frame.byteLength;
    }
  }
  return { ackFrames, ackPayloadBytes };
});

// 6. Thread visit dispatches over a 60-second active streaming turn (5s shell ticks).
const measureThreadVisitDispatchesPer60sStream = Effect.fn(
  "WireEfficiency.measureThreadVisitDispatchesPer60sStream",
)(function* () {
  vi.useFakeTimers({ now: Date.UTC(2026, 5, 20, 0, 0, 0) });
  const threadId = ThreadId.make("thread-wire-efficiency-visits");
  const ref = { environmentId: ENV_ID, threadId };
  const atSeconds = (seconds: number) =>
    seconds < 60
      ? `2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`
      : `2026-06-20T00:01:${String(seconds - 60).padStart(2, "0")}.000Z`;
  const shellAtom = Atom.make<{
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly updatedAt: string;
    readonly lastVisitedAt: string | null;
    readonly latestRun: { readonly completedAt: string | null } | null;
  } | null>({
    environmentId: ENV_ID,
    id: threadId,
    updatedAt: atSeconds(0),
    lastVisitedAt: null,
    latestRun: { completedAt: null },
  });
  const sessionGenerationAtom = Atom.make(1);
  const dispatches: Array<VisitThreadInput> = [];
  const visitQueue = yield* Queue.unbounded<VisitThreadInput>();
  const tracker = createThreadVisitTracker({
    threadOpens: makeThreadOpenLedger(),
    threadShellAtom: () => shellAtom,
    sessionGenerationAtom: () => sessionGenerationAtom,
    visit: {
      label: "wire-efficiency-visit",
      run: (_registry, value) =>
        Effect.sync(() => {
          dispatches.push(value.input);
        }).pipe(Effect.andThen(Queue.offer(visitQueue, value.input))),
    },
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(tracker(ref));
  return yield* Effect.gen(function* () {
    // Wait for the initial open-visit milestone and drain runAtomCommand's .then(accept) settlement.
    const initialVisit = yield* Queue.take(visitQueue);
    expect(initialVisit.opened).toBe(true);
    expect(initialVisit.visitedAt).toBe(atSeconds(0));
    yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));

    for (let seconds = 5; seconds <= 60; seconds += 5) {
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
      const latestRecorded = dispatches.at(-1)?.visitedAt ?? null;
      expect(latestRecorded).not.toBeNull();
      registry.set(shellAtom, {
        environmentId: ENV_ID,
        id: threadId,
        updatedAt: atSeconds(seconds),
        lastVisitedAt: latestRecorded,
        latestRun: { completedAt: null },
      });
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
    }

    const remainingVisits = yield* Queue.takeAll(visitQueue);
    expect(dispatches.length).toBe(1 + remainingVisits.length);
    return dispatches.length;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        unmount();
        registry.dispose();
        vi.useRealTimers();
      }),
    ),
  );
});

// 7. Unrelated linked PR summaries refetched when a single PR refreshes.
const measurePullRequestUnrelatedRefreshRefetches = Effect.fn(
  "WireEfficiency.measurePullRequestUnrelatedRefreshRefetches",
)(function* () {
  const prNumbers = [101, 102, 103, 104] as const;
  const readsByNumber = new Map<number, number>(prNumbers.map((n) => [n, 0]));
  const pr101Refreshed = yield* Deferred.make<void>();
  const refreshQueue = yield* Queue.unbounded<PullRequestRefreshSignal>();
  let subscribedWithScoped = false;

  const makeSummary = (number: number): PullRequestSummary => ({
    provider: SourceControlProviderKind.make("github"),
    projectId: PROJECT_ID,
    repository: "t3tools/t3code",
    number,
    title: `PR #${number}`,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    state: "open",
    headBranch: `feat/pr-${number}`,
    baseBranch: "main",
    updatedAt: "2026-06-20T00:00:00.000Z",
    observedAt: 1_000,
  });

  const client = {
    [WS_METHODS.pullRequestsSummary]: (input: PullRequestRef) =>
      Effect.gen(function* () {
        const nextCount = (readsByNumber.get(input.number) ?? 0) + 1;
        readsByNumber.set(input.number, nextCount);
        if (input.number === 101 && nextCount >= 2) {
          yield* Deferred.succeed(pr101Refreshed, undefined);
        }
        return makeSummary(input.number);
      }),
    [WS_METHODS.pullRequestsSubscribeRefreshes]: (input: PullRequestSubscribeRefreshesInput) => {
      subscribedWithScoped = input.scoped === true;
      return Stream.fromQueue(refreshQueue);
    },
  } as unknown as WsRpcProtocolClient;

  const { runtime, registry } = yield* makeRpcRuntime(client);
  const linkedSummaries = createLinkedPullRequestSummaryAtomFamily(runtime);
  const refs = prNumbers.map((number): PullRequestRef => ({
    projectId: PROJECT_ID,
    repository: "t3tools/t3code",
    number,
  }));
  const atoms = refs.map((input) => linkedSummaries({ environmentId: ENV_ID, input }));
  const unmounts = atoms.map((atom) => registry.mount(atom));
  yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((unmount) => unmount())));

  yield* Effect.forEach(atoms, (atom) => readAtomValue(registry, atom));
  for (const number of prNumbers) {
    expect(readsByNumber.get(number)).toBe(1);
  }

  // Emit one single-PR mutation refresh signal, scoped when the client opted in and legacy integer otherwise.
  yield* Queue.offer(
    refreshQueue,
    subscribedWithScoped
      ? {
          revision: 1,
          streamId: "wire-efficiency-stream",
          scope: {
            projectId: PROJECT_ID,
            projectIds: [PROJECT_ID],
            repositories: [{ host: "github.com", repository: "t3tools/t3code" }],
            reference: refs[0],
          },
          reason: "mutation",
        }
      : 1,
  );

  yield* Deferred.await(pr101Refreshed);
  yield* Effect.yieldNow;
  yield* Effect.forEach(atoms, (atom) => readAtomValue(registry, atom));

  return (
    readsByNumber.get(102)! - 1 + (readsByNumber.get(103)! - 1) + (readsByNumber.get(104)! - 1)
  );
});

// 8. Issue reads for GitLab badges linked from threads in two project bindings.
const measureGitLabLinkedIssueReads = Effect.fn("WireEfficiency.measureGitLabLinkedIssueReads")(
  function* () {
    const GITLAB = IssueTrackerKind.make("gitlab");
    const otherProject = ProjectId.make("project-wire-efficiency-other");
    const reads: IssueSummariesInput[] = [];
    let detailReads = 0;
    const client = {
      [WS_METHODS.issuesSummaries]: (input: IssueSummariesInput) =>
        Effect.sync(() => {
          reads.push(input);
          // A second binding may see fewer issues even when both point at the same repository.
          const keys = input.keys
            .toReversed()
            .filter((key) => input.projectId !== otherProject || key !== "2");
          return keys.map((key): IssueSummary => ({
            tracker: GITLAB,
            host: "gitlab.com",
            scope: input.scope,
            key,
            displayKey: `#${key}`,
            title: `Issue ${key}`,
            url: `https://gitlab.com/${input.scope}/-/issues/${key}`,
            author: null,
            state: { category: "open", name: "opened" },
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            closedAt: null,
            assignees: [],
            labels: [],
            commentCount: 0,
          }));
        }),
      [WS_METHODS.issuesDetail]: () => {
        detailReads += 1;
        return Effect.never;
      },
    } as unknown as WsRpcProtocolClient;

    const { runtime, registry, supervisor } = yield* makeRpcRuntime(client);
    const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
    const connect = (summaries: boolean) => {
      const { environment } = BASE_SERVER_CONFIG;
      const capabilities = {
        ...environment.capabilities,
        issues: true,
        ...(summaries ? { gitLabIssueSummaries: true } : {}),
      };
      const config = { ...BASE_SERVER_CONFIG, environment: { ...environment, capabilities } };
      return SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...session, initialConfig: Effect.succeed(config) }),
      );
    };
    yield* connect(true);
    const issues = createIssueEnvironmentAtoms(runtime);
    const refs = [
      ...["1", "2", "3", "4"].map((key) => [PROJECT_ID, key] as const),
      ...["1", "2"].map((key) => [otherProject, key] as const),
    ].map(([projectId, key]): IssueRef => ({
      projectId,
      tracker: GITLAB,
      host: "gitlab.com",
      scope: "acme/app",
      key,
    }));
    const atoms = refs.map((input) => issues.summary({ environmentId: ENV_ID, input }));
    const unmounts = atoms.map((atom) => registry.mount(atom));
    yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((unmount) => unmount())));

    const answers = yield* Effect.forEach(atoms, (atom) => readAtomValue(registry, atom));
    expect(answers.map((issue) => issue?.key ?? null)).toEqual(["1", "2", "3", "4", "1", null]);
    expect(reads.map((read) => [read.projectId, read.keys])).toEqual(
      expect.arrayContaining([
        [PROJECT_ID, ["1", "2", "3", "4"]],
        [otherProject, ["1", "2"]],
      ]),
    );
    // The sidebar can still be mounted when a reconnect brings back an older server.
    yield* connect(false);
    const first = atoms[0]!;
    registry.refresh(first);
    expect(yield* readAtomValue(registry, first)).toBeNull();
    return reads.length + detailReads;
  },
);

describe("client wire efficiency benchmark", () => {
  it.effect("measures client wire efficiency metrics and enforces regression ceilings", () =>
    Effect.gen(function* () {
      const lifecycleSubscriptions = yield* measureLifecycleSubscriptionsOnConnect().pipe(
        Effect.scoped,
      );
      const diffPatchRefetches = yield* measureDiffPatchRefetchesOnUnchangedPreview().pipe(
        Effect.scoped,
      );
      const unboundedPrefetches = yield* measureCommandProjectionPrefetches().pipe(Effect.scoped);
      const { ackFrames, ackPayloadBytes } = yield* measureClientStreamAcks().pipe(Effect.scoped);
      const visitDispatches = yield* measureThreadVisitDispatchesPer60sStream();
      const unrelatedPrRefetches = yield* measurePullRequestUnrelatedRefreshRefetches().pipe(
        Effect.scoped,
      );
      const gitLabLinkedIssueReads = yield* measureGitLabLinkedIssueReads().pipe(Effect.scoped);

      const metrics: ReadonlyArray<ClientWireEfficiencyMetric> = [
        {
          id: "lifecycle-subscriptions-on-connect",
          label: "Lifecycle streams opened on connect",
          unit: "count",
          observed: lifecycleSubscriptions,
          ceiling: CLIENT_WIRE_CEILINGS["lifecycle-subscriptions-on-connect"],
        },
        {
          id: "diff-patch-refetches-on-unchanged-preview",
          label: "Diff file patches refetched on unchanged preview",
          unit: "count",
          observed: diffPatchRefetches,
          ceiling: CLIENT_WIRE_CEILINGS["diff-patch-refetches-on-unchanged-preview"],
        },
        {
          id: "command-unbounded-projection-prefetches",
          label: "Unbounded thread projection prefetches in commands",
          unit: "count",
          observed: unboundedPrefetches,
          ceiling: CLIENT_WIRE_CEILINGS["command-unbounded-projection-prefetches"],
        },
        {
          id: "ws-client-acks-per-50-chunks",
          label: "Client WS Ack frames per 50 stream chunks",
          unit: "count",
          observed: ackFrames,
          ceiling: CLIENT_WIRE_CEILINGS["ws-client-acks-per-50-chunks"],
        },
        {
          id: "ws-client-ack-payload-bytes-per-50-chunks",
          label: "Client WS Ack payload bytes per 50 stream chunks",
          unit: "bytes",
          observed: ackPayloadBytes,
          ceiling: CLIENT_WIRE_CEILINGS["ws-client-ack-payload-bytes-per-50-chunks"],
        },
        {
          id: "thread-visit-dispatches-per-60s-stream",
          label: "Thread visit dispatches over 60s streaming turn",
          unit: "count",
          observed: visitDispatches,
          ceiling: CLIENT_WIRE_CEILINGS["thread-visit-dispatches-per-60s-stream"],
        },
        {
          id: "pr-unrelated-refresh-refetches",
          label: "Unrelated PR summaries refetched on single-PR refresh",
          unit: "count",
          observed: unrelatedPrRefetches,
          ceiling: CLIENT_WIRE_CEILINGS["pr-unrelated-refresh-refetches"],
        },
        {
          id: "gitlab-linked-issue-reads",
          label: "Issue reads for 6 GitLab links in 2 projects",
          unit: "count",
          observed: gitLabLinkedIssueReads,
          ceiling: CLIENT_WIRE_CEILINGS["gitlab-linked-issue-reads"],
        },
      ];

      const result: ClientWireEfficiencyResult = { schemaVersion: 1, metrics };
      emitClientWireReport(result);

      const violations = metrics
        .filter((metric) => metric.observed > metric.ceiling)
        .map(
          (metric) =>
            `${metric.id}: observed ${metric.observed} ${metric.unit} > ceiling ${metric.ceiling} ${metric.unit}`,
        );
      expect(violations).toEqual([]);
    }),
  );
});
