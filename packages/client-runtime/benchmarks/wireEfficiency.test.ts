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
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  IssueActivity,
  IssueDetail,
  IssueSummariesInput,
  IssueSummary,
  IssueTrackerKind,
  type IssueRef,
} from "@t3tools/contracts/issue";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2Command,
  OrchestrationV2GetThreadTitlesInput,
  OrchestrationV2ThreadProjection,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PullRequestRef,
  PullRequestRefreshSignal,
  PullRequestSubscribeRefreshesInput,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import { ReviewDiffPreviewInput, ReviewDiffPreviewResult } from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  ServerLifecycleStreamEvent,
  type ServerConfig as ServerConfigType,
} from "@t3tools/contracts/server";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { MAX_SOCKET_ACK_WINDOW } from "@t3tools/shared/socketFrameParts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { FakeWebSocket } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import {
  revertThreadCheckpoint,
  stopThreadSession,
  type VisitThreadInput,
} from "../src/operations/commands.ts";
import { v2Now, v2Projection, v2ThreadId } from "../src/state/orchestrationV2TestFixtures.ts";
import { createIssueEnvironmentAtoms } from "../src/state/issues.ts";
import { createOrchestrationEnvironmentAtoms } from "../src/state/orchestration.ts";
import { createLinkedPullRequestSummaryAtomFamily } from "../src/state/pullRequests.ts";
import { createReviewEnvironmentAtoms } from "../src/state/review.ts";
import { environmentSessionGenerationAtom } from "../src/state/runtime.ts";
import { createServerEnvironmentAtoms } from "../src/state/server.ts";
import { makeThreadOpenLedger } from "../src/state/threadSearch.ts";
import { createThreadVisitTracker } from "../src/state/threadVisits.ts";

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
  "linear-badge-reads-with-more-activity": 1,
  "thread-link-lookups-per-message": 1,
} as const;

const CLIENT_WIRE_REPORT_PATH_ENV = "T3CODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH";
const CLIENT_WIRE_RESULT_PATH_ENV = "T3CODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH";

const ENV_ID = EnvironmentId.make("environment-wire-efficiency");
const PROJECT_ID = ProjectId.make("project-wire-efficiency");

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const RpcAckSchema = Schema.TaggedStruct("Ack", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
});
const isRpcAck = Schema.is(RpcAckSchema);

const encodeServerLifecycleEvent = Schema.encodeSync(ServerLifecycleStreamEvent);
const decodeReviewDiffPreviewInput = Schema.decodeUnknownSync(ReviewDiffPreviewInput);
const encodeReviewDiffPreviewResult = Schema.encodeSync(ReviewDiffPreviewResult);
const encodeThreadProjection = Schema.encodeSync(OrchestrationV2ThreadProjection);
const decodeOrchestrationV2Command = Schema.decodeUnknownSync(OrchestrationV2Command);
const decodePullRequestRef = Schema.decodeUnknownSync(PullRequestRef);
const encodePullRequestSummary = Schema.encodeSync(PullRequestSummary);
const decodePullRequestSubscribeRefreshesInput = Schema.decodeUnknownSync(
  PullRequestSubscribeRefreshesInput,
);
const encodePullRequestRefreshSignal = Schema.encodeSync(PullRequestRefreshSignal);
const decodeIssueSummariesInput = Schema.decodeUnknownSync(IssueSummariesInput);
const encodeIssueSummaries = Schema.encodeSync(Schema.Array(IssueSummary));
const encodeIssueDetail = Schema.encodeSync(IssueDetail);
const encodeIssueActivity = Schema.encodeSync(IssueActivity);
const decodeThreadLinkLookup = Schema.decodeUnknownSync(OrchestrationV2GetThreadTitlesInput);

const makeWireHost = (
  capabilities: {
    readonly issues?: boolean;
    readonly gitLabIssueSummaries?: boolean;
  } = {},
) =>
  Story.Host.define(ENV_ID, {
    label: "Wire efficiency environment",
    httpBaseUrl: "https://environment.example.test",
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
      wsAckWindow: MAX_SOCKET_ACK_WINDOW,
      ...capabilities,
    },
    serverConfig: {
      cwd: "/workspace/wire-efficiency",
      keybindingsConfigPath: "/workspace/wire-efficiency/keybindings.json",
    },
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

const awaitSocketRequest = Effect.fn("WireEfficiency.awaitSocketRequest")(function* (
  socket: FakeWebSocket,
  tag: string,
) {
  for (;;) {
    const request = socket.sentRequests(tag).at(-1);
    if (request !== undefined) return request;
    yield* Queue.take(socket.sentChanges);
  }
});

// 1. Duplicate subscribeServerLifecycle streams opened on connect.
const measureLifecycleSubscriptionsOnConnect = Effect.fn(
  "WireEfficiency.measureLifecycleSubscriptionsOnConnect",
)(function* () {
  const host = makeWireHost();
  let lifecycleSubscriptions = 0;

  yield* Story.make({ name: "wire-lifecycle-subscriptions", hosts: [host] })(
    Story.Host.configure(host, "serve server lifecycle events", (h) => {
      const events: ReadonlyArray<ServerLifecycleStreamEvent> = [
        {
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: {
            environment: h.descriptor,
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
            environment: h.descriptor,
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
      const encodedEvents = events.map((event) => encodeServerLifecycleEvent(event));
      h.setRpcHandler(WS_METHODS.subscribeServerLifecycle, ({ socket, request }) =>
        Effect.sync(() => {
          lifecycleSubscriptions += 1;
          socket.sendChunk(request.id, encodedEvents);
        }),
      );
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("mount welcome, updateOutcome, and legacyThreadMigration atoms", (state) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = Atom.runtime(state.runtimeLayer());
          const initialConfigAtom = Atom.make<ServerConfigType | null>(
            state.host(host).serverConfig,
          );
          const serverAtoms = createServerEnvironmentAtoms(runtime, {
            initialConfigValueAtom: () => initialConfigAtom,
          });

          const welcomeAtom = serverAtoms.welcome({ environmentId: ENV_ID, input: {} });
          const updateOutcomeAtom = serverAtoms.updateOutcome({ environmentId: ENV_ID, input: {} });
          const migrationAtom = serverAtoms.legacyThreadMigration({
            environmentId: ENV_ID,
            input: {},
          });

          const unmounts = [
            state.atomRegistry.mount(welcomeAtom),
            state.atomRegistry.mount(updateOutcomeAtom),
            state.atomRegistry.mount(migrationAtom),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => unmounts.forEach((unmount) => unmount())),
          );

          const [welcome, outcome, migration] = yield* Effect.all([
            readStreamAtomValue(state.atomRegistry, welcomeAtom),
            readStreamAtomValue(state.atomRegistry, updateOutcomeAtom),
            readStreamAtomValue(state.atomRegistry, migrationAtom),
          ]);
          expect(welcome?.projectName).toBe("wire-efficiency");
          expect(outcome.id).toBe("update-1");
          expect(migration.status).toBe("complete");
        }),
      ),
    ),
  );

  return lifecycleSubscriptions;
});

// 2. Diff file patch refetches triggered by unchanged preview generatedAt bumps.
const measureDiffPatchRefetchesOnUnchangedPreview = Effect.fn(
  "WireEfficiency.measureDiffPatchRefetchesOnUnchangedPreview",
)(function* () {
  const host = makeWireHost();
  const filePaths = Array.from({ length: 5 }, (_, index) => `src/module-${index}.ts`);
  let previewReads = 0;
  let patchReads = 0;
  let observed = 0;

  yield* Story.make({ name: "wire-diff-patch-refetches", hosts: [host] })(
    Story.Host.configure(host, "serve diff previews and patches", (h) => {
      h.setRpcHandler(WS_METHODS.reviewGetDiffPreview, ({ socket, request }) =>
        Effect.sync(() => {
          const input = decodeReviewDiffPreviewInput(request.payload);
          if (input.file) {
            patchReads += 1;
          } else {
            previewReads += 1;
          }
          socket.sendExitSuccess(
            request.id,
            encodeReviewDiffPreviewResult({
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(previewReads),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree",
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file
                    ? `--- a/${input.file.path}\n+++ b/${input.file.path}\n+ok\n`
                    : "",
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
            }),
          );
        }),
      );
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("refresh preview with unchanged diffHash and count patch refetches", (state) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = Atom.runtime(state.runtimeLayer());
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

          const unmounts = [state.atomRegistry.mount(previewAtom)];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => unmounts.forEach((unmount) => unmount())),
          );

          // Clients list patches from the loaded preview, so they mount once it settles.
          const initialPreview = yield* readAtomValue(state.atomRegistry, previewAtom);
          unmounts.push(...patchAtoms.map((atom) => state.atomRegistry.mount(atom)));
          yield* Effect.forEach(patchAtoms, (atom) => readAtomValue(state.atomRegistry, atom));
          expect(patchReads).toBe(filePaths.length);

          // Revalidate preview later: diffHash and files are unchanged, only generatedAt advances.
          const patchReadsBeforeRefresh = patchReads;
          state.atomRegistry.refresh(previewAtom);
          const refreshedPreview = yield* readAtomValue(state.atomRegistry, previewAtom);
          expect(refreshedPreview.generatedAt).not.toEqual(initialPreview.generatedAt);
          expect(refreshedPreview.sources[0]?.diffHash).toBe(initialPreview.sources[0]?.diffHash);
          yield* Effect.forEach(patchAtoms, (atom) => readAtomValue(state.atomRegistry, atom));

          observed = patchReads - patchReadsBeforeRefresh;
        }),
      ),
    ),
  );

  return observed;
});

// 3. Full-projection prefetches issued by stopThreadSession and revertThreadCheckpoint.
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
  const host = makeWireHost();
  const encodedProjection = encodeThreadProjection(makeRichCommandProjection());
  let projectionPrefetches = 0;
  const dispatched: OrchestrationV2Command[] = [];

  yield* Story.make({ name: "wire-command-projection-prefetches", hosts: [host] })(
    Story.Host.configure(host, "serve thread projection and dispatchCommand", (h) => {
      h.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, ({ socket, request }) =>
        Effect.sync(() => {
          projectionPrefetches += 1;
          socket.sendExitSuccess(request.id, encodedProjection);
        }),
      );
      h.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, ({ socket, request }) =>
        Effect.sync(() => {
          dispatched.push(decodeOrchestrationV2Command(request.payload));
          socket.sendExitSuccess(request.id, { sequence: dispatched.length });
        }),
      );
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("execute stopThreadSession and revertThreadCheckpoint", (state) =>
      Effect.gen(function* () {
        yield* state
          .registry()
          .run(
            host.environmentId,
            stopThreadSession({
              commandId: CommandId.make("cmd-stop-session"),
              threadId: v2ThreadId,
            }),
          )
          .pipe(Effect.provide(SecureRandom.layerWebCrypto));
        yield* state
          .registry()
          .run(
            host.environmentId,
            revertThreadCheckpoint({
              commandId: CommandId.make("cmd-revert-checkpoint"),
              threadId: v2ThreadId,
              turnCount: 1,
            }),
          )
          .pipe(Effect.provide(SecureRandom.layerWebCrypto));

        expect(dispatched.map((cmd) => cmd.type)).toEqual([
          "provider-session.detach",
          "checkpoint.rollback",
        ]);
      }),
    ),
  );

  return projectionPrefetches;
});

// 4 & 5. Client WebSocket Ack frames and TX bytes per 50 inbound stream chunks.
const measureClientStreamAcks = Effect.fn("WireEfficiency.measureClientStreamAcks")(function* () {
  const host = makeWireHost();
  let ackFrames = 0;
  let ackPayloadBytes = 0;

  yield* Story.make({ name: "wire-client-stream-acks", hosts: [host] })(
    Story.Host.configure(host, "accept pullRequestsSubscribeRefreshes stream", (h) => {
      h.setRpcHandler(WS_METHODS.pullRequestsSubscribeRefreshes, () => Effect.void);
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("stream 50 inbound chunks and measure real client Ack frames and bytes", (state) =>
      Effect.gen(function* () {
        const socket = state.host(host).sockets[0]!;
        const session = yield* state.registry().run(
          host.environmentId,
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            return Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
          }),
        );

        const received = yield* Queue.unbounded<PullRequestRefreshSignal>();
        const streamFiber = yield* session.client[WS_METHODS.pullRequestsSubscribeRefreshes](
          {},
        ).pipe(
          Stream.runForEach((value) => Queue.offer(received, value)),
          Effect.forkChild,
        );
        const streamRequest = yield* awaitSocketRequest(
          socket,
          WS_METHODS.pullRequestsSubscribeRefreshes,
        );
        const sentIndexBeforeChunks = socket.sent.length;

        for (let index = 1; index <= 50; index += 1) {
          socket.sendChunk(streamRequest.id, [index]);
          const value = yield* Queue.take(received);
          expect(value).toBe(index);
        }
        // End the stream from the server so RpcClient's sequential inbound loop flushes the final Ack before Exit ends the queue.
        socket.sendExitSuccess(streamRequest.id, null);
        yield* Fiber.join(streamFiber);

        ackFrames = socket.sentAcks(streamRequest.id).length;
        let countedAcks = 0;
        for (const raw of socket.sent.slice(sentIndexBeforeChunks)) {
          const parsed = decodeJson(raw);
          if (isRpcAck(parsed) && String(parsed.requestId) === String(streamRequest.id)) {
            countedAcks += 1;
            ackPayloadBytes += utf8Bytes(raw);
          }
        }
        expect(countedAcks).toBe(ackFrames);
      }),
    ),
  );

  return { ackFrames, ackPayloadBytes };
});

// 6. Thread visit dispatches over a 60-second active streaming turn (5s shell ticks).
const measureThreadVisitDispatchesPer60sStream = Effect.fn(
  "WireEfficiency.measureThreadVisitDispatchesPer60sStream",
)(function* () {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({ now: Date.UTC(2026, 5, 20, 0, 0, 0) });
        }),
        () =>
          Effect.sync(() => {
            vi.useRealTimers();
          }),
      );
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
          }),
        ),
      );
    }),
  );
});

// 7. Unrelated linked PR summaries refetched when a single PR refreshes.
const measurePullRequestUnrelatedRefreshRefetches = Effect.fn(
  "WireEfficiency.measurePullRequestUnrelatedRefreshRefetches",
)(function* () {
  const host = makeWireHost();
  const prNumbers = [101, 102, 103, 104] as const;
  const readsByNumber = new Map<number, number>(prNumbers.map((n) => [n, 0]));
  const pr101Refreshed = yield* Deferred.make<void>();
  const refreshSubscribed = yield* Deferred.make<void>();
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

  yield* Story.make({ name: "wire-pr-unrelated-refresh-refetches", hosts: [host] })(
    Story.Host.configure(host, "serve PR summaries and refresh stream", (h) => {
      h.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
        Effect.gen(function* () {
          const input = decodePullRequestRef(request.payload);
          const nextCount = (readsByNumber.get(input.number) ?? 0) + 1;
          readsByNumber.set(input.number, nextCount);
          if (input.number === 101 && nextCount >= 2) {
            yield* Deferred.succeed(pr101Refreshed, undefined);
          }
          socket.sendExitSuccess(request.id, encodePullRequestSummary(makeSummary(input.number)));
        }),
      );
      h.setRpcHandler(WS_METHODS.pullRequestsSubscribeRefreshes, ({ socket, request }) =>
        Effect.gen(function* () {
          const input = decodePullRequestSubscribeRefreshesInput(request.payload);
          subscribedWithScoped = input.scoped === true;
          yield* Deferred.succeed(refreshSubscribed, undefined);
          for (;;) {
            const signal = yield* Queue.take(refreshQueue);
            socket.sendChunk(request.id, [encodePullRequestRefreshSignal(signal)]);
          }
        }),
      );
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("mount 4 linked PR summaries and emit one single-PR refresh", (state) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = Atom.runtime(state.runtimeLayer());
          const linkedSummaries = createLinkedPullRequestSummaryAtomFamily(runtime);
          const refs = prNumbers.map((number): PullRequestRef => ({
            projectId: PROJECT_ID,
            repository: "t3tools/t3code",
            number,
          }));
          const atoms = refs.map((input) => linkedSummaries({ environmentId: ENV_ID, input }));
          const unmounts = atoms.map((atom) => state.atomRegistry.mount(atom));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => unmounts.forEach((unmount) => unmount())),
          );

          yield* Effect.forEach(atoms, (atom) => readAtomValue(state.atomRegistry, atom));
          for (const number of prNumbers) {
            expect(readsByNumber.get(number)).toBe(1);
          }

          yield* Deferred.await(refreshSubscribed);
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
          yield* Effect.forEach(atoms, (atom) => readAtomValue(state.atomRegistry, atom));
        }),
      ),
    ),
  );

  return (
    readsByNumber.get(102)! - 1 + (readsByNumber.get(103)! - 1) + (readsByNumber.get(104)! - 1)
  );
});

// 8. Issue reads for GitLab badges linked from threads in two project bindings.
const measureGitLabLinkedIssueReads = Effect.fn("WireEfficiency.measureGitLabLinkedIssueReads")(
  function* () {
    const GITLAB = IssueTrackerKind.make("gitlab");
    const otherProject = ProjectId.make("project-wire-efficiency-other");
    const host = makeWireHost({ issues: true, gitLabIssueSummaries: true });
    const reads: IssueSummariesInput[] = [];
    let detailReads = 0;

    let firstAtom:
      | ReturnType<ReturnType<typeof createIssueEnvironmentAtoms<never, never>>["summary"]>
      | undefined;
    let reconnectedAtom: Deferred.Deferred<void> | undefined;

    yield* Story.make({ name: "wire-gitlab-linked-issue-reads", hosts: [host] })(
      Story.Host.configure(host, "serve batched GitLab issue summaries", (h) => {
        h.setRpcHandler(WS_METHODS.issuesSummaries, ({ socket, request }) =>
          Effect.sync(() => {
            const input = decodeIssueSummariesInput(request.payload);
            reads.push(input);
            // A second binding may see fewer issues even when both point at the same repository.
            const keys = input.keys
              .toReversed()
              .filter((key) => input.projectId !== otherProject || key !== "2");
            const summaries: ReadonlyArray<IssueSummary> = keys.map((key) => ({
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
            socket.sendExitSuccess(request.id, encodeIssueSummaries(summaries));
          }),
        );
        h.setRpcHandler(WS_METHODS.issuesDetail, () =>
          Effect.sync(() => {
            detailReads += 1;
          }).pipe(Effect.andThen(Effect.never)),
        );
      }),
      Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Story.do("mount 6 GitLab summary atoms and verify batched reads", (state) =>
        Effect.gen(function* () {
          const runtime = Atom.runtime(state.runtimeLayer());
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
          firstAtom = atoms[0];
          const generationAtom = environmentSessionGenerationAtom(runtime, ENV_ID);
          const unmounts = [
            state.atomRegistry.mount(generationAtom),
            ...atoms.map((atom) => state.atomRegistry.mount(atom)),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => unmounts.forEach((unmount) => unmount())),
          );

          const answers = yield* Effect.forEach(atoms, (atom) =>
            readAtomValue(state.atomRegistry, atom),
          );
          expect(answers.map((issue) => issue?.key ?? null)).toEqual([
            "1",
            "2",
            "3",
            "4",
            "1",
            null,
          ]);
          expect(reads.map((read) => [read.projectId, read.keys])).toEqual(
            expect.arrayContaining([
              [PROJECT_ID, ["1", "2", "3", "4"]],
              [otherProject, ["1", "2"]],
            ]),
          );

          const ready = yield* Deferred.make<void>();
          reconnectedAtom = ready;
          const unsubscribeGen = state.atomRegistry.subscribe(
            generationAtom,
            (generation) => {
              if (generation >= 2) {
                Deferred.doneUnsafe(ready, Effect.void);
              }
            },
            { immediate: true },
          );
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribeGen));
        }),
      ),
      // The sidebar can still be mounted when a reconnect brings back an older server.
      Story.Host.configure(
        host,
        "downgrade server capabilities without gitLabIssueSummaries",
        (h) => {
          const { gitLabIssueSummaries: _removed, ...olderCapabilities } =
            h.descriptor.capabilities;
          h.descriptor = { ...h.descriptor, capabilities: olderCapabilities };
        },
      ),
      Story.Host.dropSockets(host, { code: 1012 }),
      Story.Client.awaitPhase(host, "backoff"),
      Story.Client.retryNow(host),
      Story.Client.awaitConnected(host, { minGeneration: 2 }),
      Story.do("refresh first badge after reconnecting to older server", (state) =>
        Effect.gen(function* () {
          yield* Deferred.await(reconnectedAtom!);
          const first = firstAtom!;
          state.atomRegistry.refresh(first);
          expect(yield* readAtomValue(state.atomRegistry, first)).toBeNull();
        }),
      ),
    );

    return reads.length + detailReads;
  },
);

// 9. A Linear issue with more history than its detail carries. A badge needs the state only, so
// the later pages are read by the issue page alone, and again when that page's detail is reread.
const measureLinearBadgeReads = Effect.fn("WireEfficiency.measureLinearBadgeReads")(function* () {
  const LINEAR = IssueTrackerKind.make("linear");
  const host = makeWireHost({ issues: true });
  const input: IssueRef = { projectId: PROJECT_ID, tracker: LINEAR, scope: "ENG", key: "ENG-7" };
  const event = (id: string) => ({
    id,
    kind: "renamed" as const,
    actor: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    detail: id,
  });
  const allowed = { setState: true, comment: true, edit: true, labels: true, assignees: true };
  const detail: IssueDetail = {
    ...input,
    host: "linear.app",
    displayKey: "ENG-7",
    title: "Seven",
    url: "https://linear.app/acme/issue/ENG-7",
    author: null,
    state: { category: "open", name: "Todo" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectTitle: "Project",
    writable: true,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: true,
      templates: true,
      linkedPullRequests: true,
      events: true,
      search: true,
    },
    viewerPermissions: allowed,
    states: [],
    viewer: null,
    body: "",
    comments: [],
    commentsCursor: null,
    events: [event("first")],
    linkedPullRequests: [],
    activityCursor: "page-2",
  };
  let rereadHeld: Deferred.Deferred<void> | undefined;
  let detailReads = 0;
  let activityReads = 0;
  let badgeReads = 0;

  yield* Story.make({ name: "wire-linear-badge-reads", hosts: [host] })(
    Story.Host.configure(host, "serve a Linear issue whose detail is its first page", (h) => {
      h.setRpcHandler(WS_METHODS.issuesDetail, ({ socket, request }) =>
        Effect.gen(function* () {
          detailReads += 1;
          if (detailReads > 1) yield* Deferred.await(rereadHeld!);
          socket.sendExitSuccess(
            request.id,
            encodeIssueDetail({ ...detail, commentCount: detailReads }),
          );
        }),
      );
      h.setRpcHandler(WS_METHODS.issuesActivity, ({ socket, request }) =>
        Effect.sync(() => {
          activityReads += 1;
          socket.sendExitSuccess(
            request.id,
            encodeIssueActivity({
              events: [event(`later-${activityReads}`)],
              linkedPullRequests: [],
            }),
          );
        }),
      );
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("mount a badge, then the issue page, then reread the detail", (state) =>
      Effect.gen(function* () {
        const issues = createIssueEnvironmentAtoms(Atom.runtime(state.runtimeLayer()));
        const target = { environmentId: ENV_ID, input };
        const mount = (atom: Atom.Atom<unknown>) =>
          Effect.acquireRelease(
            Effect.sync(() => state.atomRegistry.mount(atom)),
            (unmount) => Effect.sync(unmount),
          );

        const badge = issues.detail(target, "sidebar");
        yield* mount(badge);
        expect((yield* readAtomValue(state.atomRegistry, badge)).state.name).toBe("Todo");
        badgeReads = detailReads + activityReads;

        const page = issues.detail(target);
        const activity = issues.activity(target, "page-2");
        yield* mount(page);
        yield* mount(activity);
        const shown = () =>
          readAtomValue(state.atomRegistry, activity).pipe(
            Effect.map(({ events }) => events.map(({ id }) => id)),
          );
        expect(yield* shown()).toEqual(["later-1"]);

        // A state change made on the page rereads the detail; the newest events come with it,
        // in one read once the detail has answered and none while it is on its way.
        rereadHeld = yield* Deferred.make<void>();
        state.atomRegistry.refresh(page);
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
        expect([detailReads, activityReads]).toEqual([2, 1]);
        yield* Deferred.succeed(rereadHeld, undefined);
        yield* readAtomValue(state.atomRegistry, page);
        expect(yield* shown()).toEqual(["later-2"]);
        expect([detailReads, activityReads]).toEqual([2, 2]);
      }),
    ),
  );

  return badgeReads;
});

// 10. Title lookups for one message's thread links and a row that names a thread. With a request per
// link, a phone parses the whole message again for every answer.
const measureThreadLinkLookups = Effect.fn("WireEfficiency.measureThreadLinkLookups")(function* () {
  const host = makeWireHost();
  let lookups = 0;

  yield* Story.make({ name: "wire-thread-link-lookups", hosts: [host] })(
    Story.Host.configure(host, "answer lookups for every thread but a deleted one", (h) => {
      h.serverConfig = { ...h.serverConfig, threadLinkMetadata: true };
      const title = (id: ThreadId) => `Title of ${id}`;
      for (const [method, found] of [
        [ORCHESTRATION_V2_WS_METHODS.getThreadTitles, title],
        [
          ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
          (id: ThreadId) => ({ title: title(id), projectId: PROJECT_ID }),
        ],
      ] as const) {
        h.setRpcHandler(method, ({ socket, request }) =>
          Effect.sync(() => {
            lookups += 1;
            const { threadIds } = decodeThreadLinkLookup(request.payload);
            socket.sendExitSuccess(
              request.id,
              Object.fromEntries(
                threadIds.filter((id) => id !== "deleted").map((id) => [id, found(id)]),
              ),
            );
          }),
        );
      }
    }),
    Story.Client.registerBearer(host, { bearerToken: "wire-token" }),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do("mount the lookups of 20 links and of a row that names a thread", (state) =>
      Effect.gen(function* () {
        const runtime = Atom.runtime(state.runtimeLayer());
        const { threadLinkMetadata, threadTitles } = createOrchestrationEnvironmentAtoms(runtime);
        const lookup = (id: string) =>
          readAtomValue(
            state.atomRegistry,
            threadLinkMetadata({
              environmentId: ENV_ID,
              input: { threadIds: [ThreadId.make(id)] },
            }),
          );
        const ids = Array.from({ length: 19 }, (_, index) => `linked-${index}`);
        const row = threadTitles({
          environmentId: ENV_ID,
          input: { threadIds: [ThreadId.make("read-by-agent")] },
        });
        const [answers, rowTitles] = yield* Effect.all(
          [
            Effect.forEach([...ids, "deleted"], lookup, { concurrency: "unbounded" }),
            readAtomValue(state.atomRegistry, row),
          ],
          { concurrency: "unbounded" },
        );
        expect(answers).toEqual([
          ...ids.map((id) => ({ [id]: { title: `Title of ${id}`, projectId: PROJECT_ID } })),
          {},
        ]);
        expect(rowTitles).toEqual({ "read-by-agent": "Title of read-by-agent" });
      }),
    ),
  );

  return lookups;
});

describe("client wire efficiency benchmark", () => {
  it.effect("measures client wire efficiency metrics and enforces regression ceilings", () =>
    Effect.gen(function* () {
      const { ackFrames, ackPayloadBytes } = yield* measureClientStreamAcks();
      const lifecycleSubscriptions = yield* measureLifecycleSubscriptionsOnConnect();
      const diffPatchRefetches = yield* measureDiffPatchRefetchesOnUnchangedPreview();
      const unboundedPrefetches = yield* measureCommandProjectionPrefetches();
      const visitDispatches = yield* measureThreadVisitDispatchesPer60sStream();
      const unrelatedPrRefetches = yield* measurePullRequestUnrelatedRefreshRefetches();
      const gitLabLinkedIssueReads = yield* measureGitLabLinkedIssueReads();
      const linearBadgeReads = yield* measureLinearBadgeReads();
      const threadLinkLookups = yield* measureThreadLinkLookups();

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
        {
          id: "linear-badge-reads-with-more-activity",
          label: "Issue reads for a badge on a Linear issue with more activity than one page",
          unit: "count",
          observed: linearBadgeReads,
          ceiling: CLIENT_WIRE_CEILINGS["linear-badge-reads-with-more-activity"],
        },
        {
          id: "thread-link-lookups-per-message",
          label: "Title requests for 20 thread links in one message and one row",
          unit: "count",
          observed: threadLinkLookups,
          ceiling: CLIENT_WIRE_CEILINGS["thread-link-lookups-per-message"],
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
