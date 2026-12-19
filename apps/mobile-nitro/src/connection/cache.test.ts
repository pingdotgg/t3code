import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { makeNitroEnvironmentCacheStore } from "./environmentCacheStore.ts";
import { createEnvironmentQueryStore, hashQueryKey } from "./queryCache.ts";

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
    message: "Repeated compressible Nitro thread content ".repeat(80),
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
        creationSource: "mobile",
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

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it.effect("serves memory hits immediately and survives cold reloads from disk", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      let reads = 0;
      const backend = {
        readFile: async (path: string) => {
          reads += 1;
          return files.get(path);
        },
        writeFile: async (path: string, contents: string) => {
          files.set(path, contents);
        },
      };

      const first = createEnvironmentQueryStore(backend);
      yield* first.store.save(envA, '["pull-requests","list"]', '{"entries":[1]}');
      const memoryHit = yield* first.store.load(envA, '["pull-requests","list"]');
      expect(memoryHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(0);

      // Simulate a cold restart with a fresh in-memory cache over the same disk files.
      const reopened = createEnvironmentQueryStore(backend);
      const diskHit = yield* reopened.store.load(envA, '["pull-requests","list"]');
      expect(diskHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(1);
    }),
  );

  it.effect("clears only the target environment and ignores corrupt or mismatched files", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
      });

      yield* queryStore.store.save(envA, "key-1", "payload-a");
      yield* queryStore.store.save(envB, "key-1", "payload-b");

      queryStore.clearEnvironment(envA);
      files.clear();

      expect(yield* queryStore.store.load(envA, "key-1")).toEqual(Option.none());
      expect(yield* queryStore.store.load(envB, "key-1")).toEqual(Option.some("payload-b"));

      // Corrupt disk payload returns None safely.
      const key = "corrupt-key";
      files.set(`${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`, "{bad json");
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());

      // Mismatched envelope key returns None safely (protects against hash collisions).
      files.set(
        `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`,
        JSON.stringify({ key: "different-key", payload: "wrong" }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );
});

describe("Nitro compressed thread cache", () => {
  const envA = EnvironmentId.make("env-a");
  const threadId = ThreadId.make("thread-1");
  const legacyPath = `${encodeURIComponent(envA)}/threads/${encodeURIComponent(threadId)}.json`;
  const compressedPath = `${encodeURIComponent(envA)}/threads/${encodeURIComponent(threadId)}.json.t3c`;

  it.effect(
    "writes compressed thread files, removes legacy json, falls back to legacy on read, and discards corrupt files",
    () =>
      Effect.gen(function* () {
        const { deflateRawSync, inflateRawSync } = yield* Effect.promise(() => import("node:zlib"));
        const plainFiles = new Map<string, string>();
        const compressedFiles = new Map<string, Buffer>();
        const store = makeNitroEnvironmentCacheStore({
          waitUntilIdle: Effect.void,
          waitForLaunch: Effect.void,
          threadSaveDelayMs: 0,
          getBackend: () => ({
            readCacheFile: async (path) => plainFiles.get(path),
            writeCacheFile: async (path, contents) => {
              plainFiles.set(path, contents);
            },
            readCompressedCacheFile: async (path) => {
              const raw = compressedFiles.get(path);
              if (raw === undefined) return undefined;
              if (raw.length < 4 || raw[0] !== 0x54 || raw[1] !== 0x33 || raw[2] !== 0x43) {
                throw new Error("invalid compressed header");
              }
              return inflateRawSync(raw.subarray(4)).toString("utf8");
            },
            writeCompressedCacheFile: async (path, contents) => {
              const deflated = deflateRawSync(Buffer.from(contents, "utf8"));
              compressedFiles.set(
                path,
                Buffer.concat([Buffer.from([0x54, 0x33, 0x43, 0x01]), deflated]),
              );
            },
            removeCacheFiles: async (path) => {
              plainFiles.delete(path);
              compressedFiles.delete(path);
            },
          }),
        });

        const snapshot = makeThreadSnapshot(threadId);
        // Legacy uncompressed file loads cleanly before any save upgrades it.
        const legacyJson = yield* encodeLegacyThreadSnapshot({
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
          environmentId: envA,
          threadId,
          snapshot,
        });
        plainFiles.set(legacyPath, legacyJson);
        expect(Option.getOrThrow(yield* store.loadThread(envA, threadId))).toEqual(snapshot);

        // Saving writes compressed .json.t3c and cleans up the legacy .json file.
        yield* store.saveThread(envA, snapshot);
        expect(compressedFiles.has(compressedPath)).toBe(true);
        expect(plainFiles.has(legacyPath)).toBe(false);
        expect(Option.getOrThrow(yield* store.loadThread(envA, threadId))).toEqual(snapshot);

        // Corrupt compressed file is removed and returns None.
        compressedFiles.set(compressedPath, Buffer.from([0x00, 0x01, 0x02]));
        expect(yield* store.loadThread(envA, threadId)).toEqual(Option.none());
        expect(compressedFiles.has(compressedPath)).toBe(false);
      }),
  );
});
