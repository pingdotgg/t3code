import {
  CheckpointId,
  CheckpointRef,
  EventId,
  NodeId,
  type CheckpointScopeId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { TEST_PROVIDER_DRIVER, TEST_PROVIDER_INSTANCE_ID } from "./PersistenceFixtures.ts";

export function makeCheckpointScope(
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope {
  return {
    id: scopeId,
    threadId,
    runId: null,
    nodeId: NodeId.make(`node:${scopeId}`),
    parentScopeId: null,
    providerThreadId: null,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: "/repo",
    createdAt: now,
    ...overrides,
  };
}

export function makeCheckpoint(
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  ordinalWithinScope: number,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Checkpoint> = {},
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(`checkpoint:${scopeId}:${ordinalWithinScope}`),
    threadId,
    scopeId,
    runId: null,
    nodeId: NodeId.make(`node:${scopeId}`),
    parentCheckpointId: null,
    ordinalWithinScope,
    appRunOrdinal: null,
    ref: CheckpointRef.make(`refs/t3/test/${scopeId}/${ordinalWithinScope}`),
    status: "ready",
    files: [],
    capturedAt: now,
    ...overrides,
  };
}

export function checkpointScopeCreatedEvent(
  eventId: string,
  scope: OrchestrationV2CheckpointScope,
  occurredAt: DateTime.Utc = scope.createdAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "checkpoint-scope.created" }> {
  return {
    id: EventId.make(eventId),
    type: "checkpoint-scope.created",
    threadId: scope.threadId,
    ...(scope.runId === null ? {} : { runId: scope.runId }),
    nodeId: scope.nodeId,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    occurredAt,
    payload: scope,
  };
}

export function checkpointCapturedEvent(
  eventId: string,
  checkpoint: OrchestrationV2Checkpoint,
  occurredAt: DateTime.Utc = checkpoint.capturedAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "checkpoint.captured" }> {
  return {
    id: EventId.make(eventId),
    type: "checkpoint.captured",
    threadId: checkpoint.threadId,
    ...(checkpoint.runId === null ? {} : { runId: checkpoint.runId }),
    nodeId: checkpoint.nodeId,
    driver: TEST_PROVIDER_DRIVER,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    occurredAt,
    payload: checkpoint,
  };
}

export function makeRootTurnNode(
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  scopeId: CheckpointScopeId,
  providerThreadId: ProviderThreadId | null,
  now: DateTime.Utc,
  overrides: {
    readonly status?: "running" | "waiting" | "completed" | "interrupted" | "cancelled" | "failed";
    readonly completedAt?: DateTime.Utc | null;
    readonly startedAt?: DateTime.Utc;
  } = {},
) {
  const status = overrides.status ?? "completed";
  return {
    id: nodeId,
    threadId,
    runId,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "root_turn" as const,
    status,
    countsForRun: true,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: scopeId,
    startedAt: overrides.startedAt ?? now,
    completedAt:
      overrides.completedAt !== undefined
        ? overrides.completedAt
        : status === "running" || status === "waiting"
          ? null
          : now,
  };
}

const unused = (name: string) => () => Effect.die(new Error(`Unexpected call to ${name}`));

export function checkpointStoreTestLayer(
  overrides: Partial<CheckpointStore.CheckpointStore["Service"]> = {},
): Layer.Layer<CheckpointStore.CheckpointStore> {
  return Layer.succeed(CheckpointStore.CheckpointStore, {
    isGitRepository: () => Effect.succeed(false),
    prepareProjectCheckpoint: unused("CheckpointStore.prepareProjectCheckpoint"),
    captureCheckpoint: unused("CheckpointStore.captureCheckpoint"),
    resolveCleanHead: () => Effect.succeed(null),
    captureHeadCheckpoint: unused("CheckpointStore.captureHeadCheckpoint"),
    hasCheckpointRef: () => Effect.succeed(false),
    markCheckpointScope: () => Effect.void,
    copyCheckpointRef: () => Effect.succeed(false),
    copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
    prepareRestore: () => Effect.undefined,
    isIndexLocked: () => Effect.succeed(false),
    restoreCheckpoint: unused("CheckpointStore.restoreCheckpoint"),
    saveIndex: unused("CheckpointStore.saveIndex"),
    diffCheckpoints: unused("CheckpointStore.diffCheckpoints"),
    listAuthoredPaths: () => Effect.succeed(null),
    deleteCheckpointRefs: () => Effect.void,
    // As a driver that cannot tell checkouts apart: the ref exists or it does not.
    checkpointCheckout: (input) =>
      (overrides.hasCheckpointRef?.(input) ?? Effect.succeed(false)).pipe(
        Effect.map((exists) => (exists ? "unknown" : "absent")),
      ),
    ...overrides,
  });
}

export function workspaceFoldersTestLayer(
  overrides: Partial<WorkspaceFolders.WorkspaceFolders["Service"]> = {},
): Layer.Layer<WorkspaceFolders.WorkspaceFolders> {
  return Layer.succeed(WorkspaceFolders.WorkspaceFolders, {
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
    list: unused("WorkspaceFolders.list"),
    scan: unused("WorkspaceFolders.scan"),
    ...overrides,
  });
}

export function makeRollbackAdapter(options: {
  readonly instanceId: ProviderInstanceId;
  readonly driver?: ProviderDriverKind;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly onRollbackThread?: (
    input: ProviderAdapter.ProviderAdapterRollbackThreadInput,
  ) => Effect.Effect<void>;
}): ProviderAdapter.ProviderAdapter["Service"] {
  const driver = options.driver ?? ProviderDriverKind.make("codex");
  const capabilities = options.capabilities ?? CodexProviderCapabilities;
  return {
    instanceId: options.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (openInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId: options.instanceId,
          driver,
          providerSessionId: openInput.providerSessionId,
          providerSession: {
            id: openInput.providerSessionId,
            driver,
            providerInstanceId: options.instanceId,
            status: "ready",
            cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
            model: openInput.modelSelection.model,
            capabilities,
            createdAt: now,
            openedAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.empty,
          ensureThread: unused("ProviderAdapterSessionRuntime.ensureThread"),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: unused("ProviderAdapterSessionRuntime.startTurn"),
          steerTurn: unused("ProviderAdapterSessionRuntime.steerTurn"),
          interruptTurn: unused("ProviderAdapterSessionRuntime.interruptTurn"),
          respondToRuntimeRequest: unused("ProviderAdapterSessionRuntime.respondToRuntimeRequest"),
          readThreadSnapshot: unused("ProviderAdapterSessionRuntime.readThreadSnapshot"),
          rollbackThread: (input) =>
            (options.onRollbackThread?.(input) ?? Effect.void).pipe(
              Effect.as({
                providerThread: input.providerThread,
                turns: [],
                messages: [],
                runtimeRequests: [],
              }),
            ),
          forkThread: unused("ProviderAdapterSessionRuntime.forkThread"),
        };
      }),
  };
}
