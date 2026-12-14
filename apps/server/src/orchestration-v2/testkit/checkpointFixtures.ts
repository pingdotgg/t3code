import {
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";

const unused = (name: string) => () => Effect.die(new Error(`Unexpected call to ${name}`));

export function checkpointStoreTestLayer(
  overrides: Partial<CheckpointStore.CheckpointStore["Service"]> = {},
): Layer.Layer<CheckpointStore.CheckpointStore> {
  return Layer.succeed(CheckpointStore.CheckpointStore, {
    isGitRepository: () => Effect.succeed(false),
    captureCheckpoint: unused("CheckpointStore.captureCheckpoint"),
    resolveCleanHead: () => Effect.succeed(null),
    captureHeadCheckpoint: unused("CheckpointStore.captureHeadCheckpoint"),
    hasCheckpointRef: () => Effect.succeed(false),
    copyCheckpointRef: () => Effect.succeed(false),
    copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
    restoreCheckpoint: unused("CheckpointStore.restoreCheckpoint"),
    diffCheckpoints: unused("CheckpointStore.diffCheckpoints"),
    listAuthoredPaths: () => Effect.succeed(null),
    deleteCheckpointRefs: () => Effect.void,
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
    input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput,
  ) => Effect.Effect<void>;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  const driver = options.driver ?? ProviderDriverKind.make("codex");
  const capabilities = options.capabilities ?? CodexProviderCapabilitiesV2;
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
          ensureThread: unused("ProviderAdapterV2SessionRuntime.ensureThread"),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: unused("ProviderAdapterV2SessionRuntime.startTurn"),
          steerTurn: unused("ProviderAdapterV2SessionRuntime.steerTurn"),
          interruptTurn: unused("ProviderAdapterV2SessionRuntime.interruptTurn"),
          respondToRuntimeRequest: unused(
            "ProviderAdapterV2SessionRuntime.respondToRuntimeRequest",
          ),
          readThreadSnapshot: unused("ProviderAdapterV2SessionRuntime.readThreadSnapshot"),
          rollbackThread: (input) =>
            (options.onRollbackThread?.(input) ?? Effect.void).pipe(
              Effect.as({
                providerThread: input.providerThread,
                turns: [],
                messages: [],
                runtimeRequests: [],
              }),
            ),
          forkThread: unused("ProviderAdapterV2SessionRuntime.forkThread"),
        };
      }),
  };
}
