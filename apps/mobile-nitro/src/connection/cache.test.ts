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
import { createImageStore } from "./imageStore.ts";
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
  const threadPath = `${encodeURIComponent(envA)}/threads/${encodeURIComponent(threadId)}.json`;

  it.effect(
    "keeps a single copy across upgrades, preserves unreadable files and discards corrupt data",
    () =>
      Effect.gen(function* () {
        const { deflateRawSync, inflateRawSync } = yield* Effect.promise(() => import("node:zlib"));
        const files = new Map<string, string | Buffer>();
        let failRead = false;
        const store = makeNitroEnvironmentCacheStore({
          waitUntilIdle: Effect.void,
          waitForLaunch: Effect.void,
          threadSaveDelayMs: 0,
          getBackend: () => ({
            readCacheFile: async (path) => files.get(path)?.toString(),
            writeCacheFile: async (path, contents) => {
              files.set(path, contents);
            },
            async readCompressedCacheFile(path) {
              if (!this) throw new Error("unbound Nitro read");
              if (failRead) throw new Error("I/O failure");
              const raw = files.get(path);
              if (!Buffer.isBuffer(raw)) return raw;
              return raw[0] === 0x54 ? inflateRawSync(raw.subarray(4)).toString("utf8") : "";
            },
            async writeCompressedCacheFile(path, contents) {
              if (!this) throw new Error("unbound Nitro write");
              files.set(
                path,
                Buffer.concat([Buffer.from([0x54, 0x33, 0x43, 0x01]), deflateRawSync(contents)]),
              );
            },
            removeCacheFiles: async (path) => {
              files.delete(path);
            },
          }),
        });

        const snapshot = makeThreadSnapshot(threadId);
        const legacyJson = yield* encodeLegacyThreadSnapshot({
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
          environmentId: envA,
          threadId,
          snapshot,
        });
        files.set(threadPath, legacyJson);
        expect(Option.getOrThrow(yield* store.loadThread(envA, threadId))).toEqual(snapshot);
        yield* store.saveThread(envA, snapshot);
        expect(files.get(threadPath)).toBeInstanceOf(Buffer);
        failRead = true;
        yield* Effect.flip(store.loadThread(envA, threadId));
        failRead = false;
        expect(Option.getOrThrow(yield* store.loadThread(envA, threadId))).toEqual(snapshot);
        expect(yield* store.saveThreadIfNewer(envA, snapshot, () => true)).toBe(false);
        const newer = { ...snapshot, snapshotSequence: snapshot.snapshotSequence + 1 };
        expect(yield* store.saveThreadIfNewer(envA, newer, () => true)).toBe(true);
        expect(Option.getOrThrow(yield* store.loadThread(envA, threadId))).toEqual(newer);
        files.set(threadPath, legacyJson);
        expect(Option.getOrThrow(yield* store.loadThread(envA, threadId))).toEqual(snapshot);
        files.set(threadPath, Buffer.from([0, 1, 2]));
        expect(yield* store.saveThreadIfNewer(envA, newer, () => true)).toBe(false);
        expect(yield* store.loadThread(envA, threadId)).toEqual(Option.none());
        expect(files.has(threadPath)).toBe(false);
      }),
  );
});

describe("createImageStore", () => {
  const environmentId = EnvironmentId.make("env-a");

  function setup(megabytes: number) {
    const image = new Uint8Array(megabytes * 1024 * 1024);
    image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const files = new Map<string, ArrayBuffer>();
    let downloads = 0;
    const open = () => {
      const store = createImageStore({
        readFile: async (path) => {
          const bytes = files.get(path);
          if (bytes === undefined) throw new Error("No such file");
          return bytes;
        },
        writeFile: async (path, bytes) => {
          files.set(path, bytes);
        },
        removeFiles: async (path) => {
          for (const file of files.keys()) if (file.startsWith(`${path}/`)) files.delete(file);
        },
        filesSize: async (path) =>
          [...files].reduce(
            (size, [file, bytes]) => (file.startsWith(`${path}/`) ? size + bytes.byteLength : size),
            0,
          ),
        fileName: (key) => `${key}.image`,
      });
      const clear = () => store.clearEnvironment(environmentId);
      const load = async (key: string, meanwhile = () => {}, mayStay = () => true) => {
        await store.load(
          environmentId,
          key,
          async () => {
            downloads += 1;
            meanwhile();
            return image.buffer;
          },
          mayStay,
        );
        // Resolves once every write before it is done.
        await store.clearEnvironment(EnvironmentId.make("env-b"));
      };
      return { load, clear };
    };
    const stored = () => [...files.keys()].flatMap((file) => /(\w+)\.image$/.exec(file)?.[1] ?? []);
    return { open, stored, downloads: () => downloads };
  }

  it("stores no download of an environment that was cleared or removed meanwhile", async () => {
    const { open, stored, downloads } = setup(1);
    const { load, clear } = open();
    await load("kept");
    await load("kept");
    expect(downloads()).toBe(1);

    const lookup = load("clearedInLookup");
    await clear();
    await lookup;
    await load("clearedInDownload", clear);
    let registered = true;
    await load(
      "removed",
      () => {
        registered = false;
      },
      () => registered,
    );
    expect(stored()).toEqual(["kept"]);
  });

  it("keeps the newest images within its limit, also after an app start", async () => {
    const { open, stored } = setup(10);
    const { load } = open();
    for (const key of "abcdefghijkl") await load(key);
    // Both folders are full now, and only the older one may be emptied.
    await open().load("m");
    expect(stored().sort().join("")).toBe("ghijklm");
  });
});
