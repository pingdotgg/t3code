import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  Persistence,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
const encodeLegacyThreadSnapshot = Schema.encodeEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);

function makeThreadSnapshot(threadId: ThreadId): OrchestrationV2ThreadDetailSnapshot {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const item = {
    id: TurnItemId.make("item-1"),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "system_notice" as const,
    message: "Repeated compressible thread content ".repeat(120),
  };
  return {
    snapshotSequence: 4,
    projection: {
      thread: {
        id: threadId,
        projectId: ProjectId.make("project-1"),
        title: "Thread",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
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
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
        settledOverride: null,
        settledAt: NOW,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [item],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        },
      ],
      updatedAt: NOW,
    },
  };
}

async function readRawThreadRecord(key: string): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("t3code:connection-runtime");
    req.addEventListener("success", () => resolve(req.result));
    req.addEventListener("error", () => reject(req.error));
  });
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const req = db.transaction("thread", "readonly").objectStore("thread").get(key);
      req.addEventListener("success", () => resolve(req.result));
      req.addEventListener("error", () => reject(req.error));
    });
  } finally {
    db.close();
  }
}

async function writeRawThreadRecord(key: string, value: unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("t3code:connection-runtime");
    req.addEventListener("success", () => resolve(req.result));
    req.addEventListener("error", () => reject(req.error));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("thread", "readwrite");
      tx.objectStore("thread").put(value, key);
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("abort", () => reject(tx.error));
    });
  } finally {
    db.close();
  }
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

describe("IndexedDB compressed thread cache", () => {
  it.effect(
    "stores compressed bytes, reads legacy uncompressed strings, and discards corrupt bytes",
    () =>
      Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("thread-compress-env");
        const threadId = ThreadId.make("thread-compress-1");
        const legacyThreadId = ThreadId.make("thread-legacy-1");
        const snapshot = makeThreadSnapshot(threadId);
        const legacySnapshot = makeThreadSnapshot(legacyThreadId);

        yield* cache.saveThread(environmentId, snapshot);
        const stored = yield* Effect.promise(() =>
          readRawThreadRecord(`${environmentId}:${threadId}`),
        );
        expect(stored).toBeInstanceOf(Uint8Array);
        expect((stored as Uint8Array)[0]).toBe(0x1f);
        expect((stored as Uint8Array)[1]).toBe(0x8b);
        expect(Option.getOrThrow(yield* cache.loadThread(environmentId, threadId))).toEqual(
          snapshot,
        );

        const legacyJson = yield* encodeLegacyThreadSnapshot({
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
          environmentId,
          threadId: legacyThreadId,
          snapshot: legacySnapshot,
        });
        yield* Effect.promise(() =>
          writeRawThreadRecord(`${environmentId}:${legacyThreadId}`, legacyJson),
        );
        expect(Option.getOrThrow(yield* cache.loadThread(environmentId, legacyThreadId))).toEqual(
          legacySnapshot,
        );

        yield* Effect.promise(() =>
          writeRawThreadRecord(
            `${environmentId}:${threadId}`,
            new Uint8Array([0x1f, 0x8b, 0, 1, 2]),
          ),
        );
        expect(yield* cache.loadThread(environmentId, threadId)).toEqual(Option.none());
        expect(
          yield* Effect.promise(() => readRawThreadRecord(`${environmentId}:${threadId}`)),
        ).toBeUndefined();

        yield* cache.clear(environmentId);
      }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const fixture = makeThreadProjectionFixture();
      const projection = {
        ...fixture,
        thread: { ...fixture.thread, title: "Compressible ".repeat(180) },
      };
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
