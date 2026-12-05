import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  StoredOrchestrationShellSnapshot,
} from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ConnectionStorage from "./storage";

const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const encodeLegacyShell = Schema.encodeSync(
  Schema.fromJsonString(StoredOrchestrationShellSnapshot),
);

function makeThread(id: string, title = `Thread ${id}`): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: PROJECT_ID,
    title,
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: {
      instanceId: PROVIDER_INSTANCE_ID,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: NOW,
    activityRunStartedAt: null,
    activityRunStatus: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    lastVisitedAt: null,
    titleRegeneration: null,
    deletedAt: null,
  };
}

function makeSnapshot(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  archivedThreads: ReadonlyArray<OrchestrationV2ThreadShell> = [],
  snapshotSequence = 1,
): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence,
    projects: [
      {
        id: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/repo",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-07-29T12:00:00.000Z",
        updatedAt: "2026-07-29T12:00:00.000Z",
      },
    ],
    threads,
    archivedThreads,
  };
}

async function openRawDatabase(): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => {
    const request = indexedDB.open("t3code:connection-runtime");
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("success", () => resolve(request.result));
  });
}

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB incremental shell cache", () => {
  it.effect("persists, updates incrementally, removes deleted rows, and clears cleanly", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const envId = EnvironmentId.make("shell-incremental-env");
      const origin = {
        serverVersion: "0.1.13",
        databaseMigration: 42,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        snapshotAt: 1_700_000_000_000,
      };
      const t1 = makeThread("t-1", "First");
      const t2 = makeThread("t-2", "Second");
      const t3 = makeThread("t-3", "Third");
      const initial = makeSnapshot([t1, t2, t3], [], 10);

      yield* cache.saveShell(envId, initial, origin);
      const loaded1 = Option.getOrThrow(yield* cache.loadShell(envId));
      expect(loaded1.threads.map((t) => [t.id, t.title])).toEqual([
        ["t-1", "First"],
        ["t-2", "Second"],
        ["t-3", "Third"],
      ]);
      expect(loaded1.origin).toEqual(origin);

      // Update one row, keep t1 by reference, remove t3, add t4, archive t2.
      const t1Same = loaded1.threads[0]!;
      const t4 = makeThread("t-4", "Fourth");
      const t2Archived = { ...t2, archivedAt: NOW };
      const updated = makeSnapshot([t1Same, { ...t4, title: "Fourth updated" }], [t2Archived], 11);
      yield* cache.saveShell(envId, updated, origin);

      const loaded2 = Option.getOrThrow(yield* cache.loadShell(envId));
      expect(loaded2.snapshotSequence).toBe(11);
      expect(loaded2.threads.map((t) => [t.id, t.title])).toEqual([
        ["t-1", "First"],
        ["t-4", "Fourth updated"],
      ]);
      expect(loaded2.archivedThreads.map((t) => t.id)).toEqual(["t-2"]);

      yield* cache.clear(envId);
      expect(yield* cache.loadShell(envId)).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("reads legacy JSON shell records and upgrades them on the next save", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const envId = EnvironmentId.make("shell-legacy-env");
      const t1 = makeThread("legacy-1", "Legacy Thread");
      const snapshot = makeSnapshot([t1], [], 5);

      // Ensure DB exists, then write a legacy monolithic JSON string into the shell store.
      yield* cache.clear(envId);
      const rawJson = encodeLegacyShell({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId: envId,
        snapshot,
      });
      yield* Effect.promise(async () => {
        const db = await openRawDatabase();
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction("shell", "readwrite");
            tx.addEventListener("complete", () => resolve());
            tx.addEventListener("abort", () => reject(tx.error));
            tx.objectStore("shell").put(rawJson, envId);
          });
        } finally {
          db.close();
        }
      });

      const loadedLegacy = Option.getOrThrow(yield* cache.loadShell(envId));
      expect(loadedLegacy.threads.map((t) => [t.id, t.title])).toEqual([
        ["legacy-1", "Legacy Thread"],
      ]);

      // Subsequent save upgrades to incremental format cleanly.
      const next = makeSnapshot([{ ...t1, title: "Upgraded" }], [], 6);
      yield* cache.saveShell(envId, next);
      const loadedUpgraded = Option.getOrThrow(yield* cache.loadShell(envId));
      expect(loadedUpgraded.threads.map((t) => [t.id, t.title])).toEqual([
        ["legacy-1", "Upgraded"],
      ]);

      // Corrupting a referenced row discards the incomplete shell cache instead of failing.
      yield* Effect.promise(async () => {
        const db = await openRawDatabase();
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction("shell-rows", "readwrite");
            tx.addEventListener("complete", () => resolve());
            tx.addEventListener("abort", () => reject(tx.error));
            tx.objectStore("shell-rows").delete(`${envId}\0t\0legacy-1`);
          });
        } finally {
          db.close();
        }
      });
      expect(yield* cache.loadShell(envId)).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
