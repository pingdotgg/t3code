import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import {
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  isValidAntigravityUsageCacheDocument,
  type CachedDatabase,
} from "../provider/Drivers/antigravityUsageReader.ts";
import { makeUsageCacheStore } from "./usageCacheStore.ts";

interface FakeEntry {
  readonly rows: number;
  readonly tag: string;
}

function makeFakeStore(filePath: string) {
  return makeUsageCacheStore<FakeEntry>({
    filePath,
    collection: "files",
    rows: (entry) => entry.rows,
    encode: (entries, extra) =>
      JSON.stringify({
        ...extra,
        files: Object.fromEntries(entries),
      }),
    decode: (document) => {
      const map = new Map<string, FakeEntry>();
      if (typeof document !== "object" || document === null) return map;
      const files = Reflect.get(document, "files");
      if (typeof files !== "object" || files === null || Array.isArray(files)) return map;
      for (const [key, value] of Object.entries(files)) {
        if (
          typeof value === "object" &&
          value !== null &&
          typeof Reflect.get(value, "rows") === "number" &&
          typeof Reflect.get(value, "tag") === "string"
        ) {
          map.set(key, {
            rows: Reflect.get(value, "rows") as number,
            tag: Reflect.get(value, "tag") as string,
          });
        }
      }
      return map;
    },
  });
}

describe("makeUsageCacheStore", () => {
  it.layer(NodeServices.layer)("archive lifecycle", (it) => {
    it.effect("keeps small caches in a single file without creating an archive", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
        const filePath = path.join(dir, "cache.json");
        const store = makeFakeStore(filePath);
        const entries = new Map<string, FakeEntry>([
          ["a", { rows: 10, tag: "v1" }],
          ["b", { rows: 20, tag: "v1" }],
        ]);
        yield* store.write(entries, { version: 1 });
        const names = yield* fs.readDirectory(dir);
        assert.deepStrictEqual(names, ["cache.json"]);
        const loaded = yield* makeFakeStore(filePath).read;
        assert.isTrue(loaded.complete);
        assert.deepStrictEqual([...loaded.entries], [...entries]);
      }),
    );

    it.effect("hardlinks unchanged archive, preserves order, and compacts on key removal", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
        const filePath = path.join(dir, "cache.json");
        const store = makeFakeStore(filePath);
        const stable: FakeEntry = { rows: 9000, tag: "stable" };
        const initial = new Map<string, FakeEntry>([
          ["stable", stable],
          ["active", { rows: 10, tag: "v1" }],
        ]);
        yield* store.write(initial, { meta: 1 });
        const afterInitial = yield* fs.readDirectory(dir);
        const initialArchive = afterInitial.find((name) => name !== "cache.json");
        assert.isDefined(initialArchive);
        const initialArchiveStat = yield* fs.stat(path.join(dir, initialArchive!));

        // Small delta + reordered keys reuses the archive inode and records order.
        const updated = new Map<string, FakeEntry>([
          ["active", { rows: 12, tag: "v2" }],
          ["stable", stable],
        ]);
        yield* store.write(updated, { meta: 2 });
        const afterDelta = yield* fs.readDirectory(dir);
        assert.strictEqual(afterDelta.length, 2);
        const deltaArchive = afterDelta.find((name) => name !== "cache.json")!;
        assert.notStrictEqual(deltaArchive, initialArchive);
        const deltaArchiveStat = yield* fs.stat(path.join(dir, deltaArchive));
        assert.deepStrictEqual(deltaArchiveStat.ino, initialArchiveStat.ino);

        const reloaded = yield* makeFakeStore(filePath).read;
        assert.isTrue(reloaded.complete);
        assert.deepStrictEqual([...reloaded.entries.keys()], ["active", "stable"]);
        assert.strictEqual(reloaded.entries.get("active")?.tag, "v2");

        // Removing a key from the archived base compacts cleanly and drops the old archive.
        const compacted = new Map<string, FakeEntry>([
          ["stable", stable],
          ["replacement", { rows: 15, tag: "v3" }],
        ]);
        yield* store.write(compacted, { meta: 3 });
        const afterCompact = yield* fs.readDirectory(dir);
        assert.strictEqual(afterCompact.length, 2);
        const compactArchive = afterCompact.find((name) => name !== "cache.json")!;
        const compactArchiveStat = yield* fs.stat(path.join(dir, compactArchive));
        assert.notStrictEqual(
          Option.getOrUndefined(compactArchiveStat.ino),
          Option.getOrUndefined(initialArchiveStat.ino),
        );
        const afterReload = yield* makeFakeStore(filePath).read;
        assert.isFalse(afterReload.entries.has("active"));
        assert.strictEqual(afterReload.entries.get("replacement")?.tag, "v3");
      }),
    );

    it.effect(
      "removes replaced corrupt archives, prunes verified stale orphans, and spares unrelated files",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
          const filePath = path.join(dir, "cache.json");
          const oldArchiveId = "11111111-1111-4111-8111-111111111111";
          const staleOrphanId = "22222222-2222-4222-8222-222222222222";
          const freshSiblingId = "33333333-3333-4333-8333-333333333333";
          const unrelatedOldId = "44444444-4444-4444-8444-444444444444";

          // Write a corrupt base archive (one bad entry -> complete = false) + main file referencing it.
          yield* fs.writeFileString(
            `${filePath}.${oldArchiveId}`,
            JSON.stringify({
              files: {
                good: { rows: 9000, tag: "ok" },
                corrupt: { rows: "bad", tag: 123 },
              },
            }),
          );
          yield* fs.writeFileString(
            filePath,
            JSON.stringify({
              archive: { id: oldArchiveId },
              files: { active: { rows: 5, tag: "v1" } },
            }),
          );
          // Genuine stale crash orphan (valid archive document, > 1h old) should be pruned.
          const stalePath = `${filePath}.${staleOrphanId}`;
          yield* fs.writeFileString(
            stalePath,
            JSON.stringify({ files: { old: { rows: 9000, tag: "orphan" } } }),
          );
          yield* fs.utimes(stalePath, 0, 0);
          // Unrelated old UUID-named regular file (not an archive document) must NOT be deleted.
          const unrelatedPath = `${filePath}.${unrelatedOldId}`;
          yield* fs.writeFileString(unrelatedPath, "{}");
          yield* fs.utimes(unrelatedPath, 0, 0);
          // Old UUID-named file whose envelope matches but contains undecodable entries must NOT be deleted.
          const undecodableOldId = "45454545-4545-4545-8545-454545454545";
          const undecodablePath = `${filePath}.${undecodableOldId}`;
          yield* fs.writeFileString(
            undecodablePath,
            JSON.stringify({ files: { bogus: { rows: "bad", tag: 123 } } }),
          );
          yield* fs.utimes(undecodablePath, 0, 0);
          // Fresh archive sibling within the 1h grace window must NOT be deleted.
          const freshPath = `${filePath}.${freshSiblingId}`;
          yield* fs.writeFileString(
            freshPath,
            JSON.stringify({ files: { recent: { rows: 9000, tag: "fresh" } } }),
          );
          const freshStat = yield* fs.stat(freshPath);
          const freshMtimeMs = Option.getOrUndefined(freshStat.mtime)?.getTime() ?? 10_000_000;
          yield* TestClock.setTime(freshMtimeMs + 30 * 60 * 1000);

          const store = makeFakeStore(filePath);
          const loaded = yield* store.read;
          assert.isFalse(loaded.complete);
          assert.isTrue(loaded.entries.has("good"));
          assert.isFalse(loaded.entries.has("corrupt"));

          // Next write heals into a fresh archive, deletes the old corrupt archive,
          // prunes the verified stale orphan, and keeps the fresh sibling and unrelated file.
          yield* store.write(loaded.entries, { healed: true });
          const names = yield* fs.readDirectory(dir);
          assert.isFalse(names.includes(`cache.json.${oldArchiveId}`));
          assert.isFalse(names.includes(`cache.json.${staleOrphanId}`));
          assert.isTrue(names.includes(`cache.json.${freshSiblingId}`));
          assert.isTrue(names.includes(`cache.json.${unrelatedOldId}`));
          assert.isTrue(names.includes(`cache.json.${undecodableOldId}`));
          assert.isTrue(names.includes("cache.json"));
        }),
    );

    it.effect("preserves delta and blocks destructive writes on transient read errors", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
        const filePath = path.join(dir, "cache.json");
        const writer = makeFakeStore(filePath);
        const stable: FakeEntry = { rows: 9000, tag: "stable" };
        yield* writer.write(
          new Map([
            ["stable", stable],
            ["active", { rows: 10, tag: "v1" }],
          ]),
          {},
        );
        yield* writer.write(
          new Map([
            ["stable", stable],
            ["active", { rows: 12, tag: "v2" }],
          ]),
          {},
        );
        const archiveName = (yield* fs.readDirectory(dir)).find((name) => name !== "cache.json")!;
        const archiveFile = path.join(dir, archiveName);

        let failPath: string | null = archiveFile;
        const faultyFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (target, encoding) =>
            failPath === target
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: target,
                    description: "EIO",
                  }),
                )
              : fs.readFileString(target, encoding),
        };

        // Transient archive EIO preserves delta entries, marks incomplete, and blocks writes.
        const reader = makeFakeStore(filePath);
        const degraded = yield* reader.read.pipe(
          Effect.provideService(FileSystem.FileSystem, faultyFs),
        );
        assert.isFalse(degraded.complete);
        assert.strictEqual(degraded.entries.get("active")?.tag, "v2");
        assert.isFalse(degraded.entries.has("stable"));

        const blockedWrite = yield* Effect.result(
          reader
            .write(new Map([["active", { rows: 13, tag: "v3" }]]), {})
            .pipe(Effect.provideService(FileSystem.FileSystem, faultyFs)),
        );
        assert.isTrue(Result.isFailure(blockedWrite));
        assert.isTrue(yield* fs.exists(archiveFile));

        // Once EIO clears, a healthy read recovers full state and unblocks writes.
        failPath = null;
        const recovered = yield* reader.read.pipe(
          Effect.provideService(FileSystem.FileSystem, faultyFs),
        );
        assert.isTrue(recovered.complete);
        assert.strictEqual(recovered.entries.get("stable")?.tag, "stable");
        assert.strictEqual(recovered.entries.get("active")?.tag, "v2");
        yield* reader.write(recovered.entries, { recovered: true });

        // Transient manifest EIO also blocks destructive replacement until recovery.
        failPath = filePath;
        const manifestReader = makeFakeStore(filePath);
        const failedManifest = yield* Effect.result(
          manifestReader.read.pipe(Effect.provideService(FileSystem.FileSystem, faultyFs)),
        );
        assert.isTrue(Result.isFailure(failedManifest));
        const blockedManifestWrite = yield* Effect.result(
          manifestReader
            .write(new Map([["only", { rows: 1, tag: "new" }]]), {})
            .pipe(Effect.provideService(FileSystem.FileSystem, faultyFs)),
        );
        assert.isTrue(Result.isFailure(blockedManifestWrite));
      }),
    );

    it.effect("rejects malformed or empty archive bases and missing delta collections", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
        const filePath = path.join(dir, "cache.json");
        const archiveId = "55555555-5555-4555-8555-555555555555";
        const archiveFile = `${filePath}.${archiveId}`;

        // 1. Archive containing `{}` (missing collection) must not report complete.
        yield* fs.writeFileString(archiveFile, "{}");
        yield* fs.writeFileString(
          filePath,
          JSON.stringify({
            archive: { id: archiveId },
            files: { active: { rows: 3, tag: "delta" } },
          }),
        );
        const emptyObjLoaded = yield* makeFakeStore(filePath).read;
        assert.isFalse(emptyObjLoaded.complete);
        assert.strictEqual(emptyObjLoaded.entries.get("active")?.tag, "delta");

        // 2. Archive with empty valid collection `{ files: {} }` must not report complete or be reused.
        yield* fs.writeFileString(archiveFile, JSON.stringify({ files: {} }));
        const emptyBaseStore = makeFakeStore(filePath);
        const emptyBaseLoaded = yield* emptyBaseStore.read;
        assert.isFalse(emptyBaseLoaded.complete);
        yield* emptyBaseStore.write(
          new Map([
            ["stable", { rows: 9000, tag: "fresh" }],
            ["active", { rows: 3, tag: "delta" }],
          ]),
          {},
        );
        assert.isFalse(yield* fs.exists(archiveFile));

        // 3. Manifest missing delta collection must not resurrect superseded archive entries.
        const archiveId2 = "66666666-6666-4666-8666-666666666666";
        yield* fs.writeFileString(
          `${filePath}.${archiveId2}`,
          JSON.stringify({
            files: {
              stable: { rows: 9000, tag: "base" },
              active: { rows: 10, tag: "superseded-v1" },
            },
          }),
        );
        yield* fs.writeFileString(filePath, JSON.stringify({ archive: { id: archiveId2 } }));
        const missingDelta = yield* makeFakeStore(filePath).read;
        assert.isFalse(missingDelta.complete);
        assert.strictEqual(missingDelta.entries.size, 0);

        // 4. Base archive containing a nested `archive` header must not pass completeness or be reused.
        const archiveId3 = "77777777-7777-4777-8777-777777777777";
        const nestedId = "88888888-8888-4888-8888-888888888888";
        yield* fs.writeFileString(
          `${filePath}.${archiveId3}`,
          JSON.stringify({
            archive: { id: nestedId },
            files: { stable: { rows: 9000, tag: "nested" } },
          }),
        );
        yield* fs.writeFileString(
          filePath,
          JSON.stringify({
            archive: { id: archiveId3 },
            files: { active: { rows: 3, tag: "delta" } },
          }),
        );
        const nestedBase = yield* makeFakeStore(filePath).read;
        assert.isFalse(nestedBase.complete);
        assert.isFalse(nestedBase.entries.has("stable"));
        assert.strictEqual(nestedBase.entries.get("active")?.tag, "delta");
      }),
    );

    it.effect(
      "retries across multiple concurrent archive rotations and blocks destructive writes if contention persists",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
          const filePath = path.join(dir, "cache.json");
          const stable: FakeEntry = { rows: 9000, tag: "stable" };
          const writer = makeFakeStore(filePath);
          yield* writer.write(
            new Map([
              ["stable", stable],
              ["active", { rows: 10, tag: "v1" }],
            ]),
            {},
          );

          // Simulate two consecutive archive rotations right before the reader opens each archive.
          let rotationsRemaining = 2;
          let version = 1;
          const rotatingFs: FileSystem.FileSystem = {
            ...fs,
            readFileString: (target, encoding) =>
              Effect.gen(function* () {
                if (target !== filePath && rotationsRemaining > 0) {
                  rotationsRemaining -= 1;
                  version += 1;
                  yield* writer
                    .write(
                      new Map([
                        ["stable", stable],
                        ["active", { rows: 10 + version, tag: `v${version}` }],
                      ]),
                      {},
                    )
                    .pipe(
                      Effect.provideService(FileSystem.FileSystem, fs),
                      Effect.provideService(Path.Path, path),
                    );
                }
                return yield* fs.readFileString(target, encoding);
              }),
          };
          const recovered = yield* makeFakeStore(filePath).read.pipe(
            Effect.provideService(FileSystem.FileSystem, rotatingFs),
          );
          assert.isTrue(recovered.complete);
          assert.isFalse(recovered.blocked);
          assert.strictEqual(recovered.entries.get("stable")?.tag, "stable");
          assert.strictEqual(recovered.entries.get("active")?.tag, "v3");

          // If rotations outlast all retries, absence is unconfirmed: block destructive writes.
          rotationsRemaining = 10;
          const contendedStore = makeFakeStore(filePath);
          const contended = yield* contendedStore.read.pipe(
            Effect.provideService(FileSystem.FileSystem, rotatingFs),
          );
          assert.isFalse(contended.complete);
          assert.isTrue(contended.blocked);
          const writeBlocked = yield* Effect.result(
            contendedStore.write(new Map([["only", { rows: 1, tag: "partial" }]]), {}),
          );
          assert.isTrue(Result.isFailure(writeBlocked));

          // Stable manifest with genuinely deleted archive confirms absence and allows healing.
          const currentArchive = (yield* fs.readDirectory(dir)).find(
            (name) => name !== "cache.json",
          )!;
          yield* fs.remove(path.join(dir, currentArchive));
          const missingStore = makeFakeStore(filePath);
          const missing = yield* missingStore.read;
          assert.isFalse(missing.complete);
          assert.isFalse(missing.blocked);
          yield* missingStore.write(
            new Map([
              ["stable", stable],
              ["active", { rows: 15, tag: "healed" }],
            ]),
            {},
          );
          const healed = yield* makeFakeStore(filePath).read;
          assert.isTrue(healed.complete);
          assert.strictEqual(healed.entries.get("active")?.tag, "healed");
        }),
    );

    it.effect(
      "refreshes hardlinked archive mtime so overlapping writers cannot prune an in-flight archive",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
          const filePath = path.join(dir, "cache.json");
          const stable: FakeEntry = { rows: 9000, tag: "stable" };

          const seed = makeFakeStore(filePath);
          yield* seed.write(
            new Map([
              ["stable", stable],
              ["active", { rows: 10, tag: "v1" }],
            ]),
            {},
          );
          const initialArchive = (yield* fs.readDirectory(dir)).find(
            (name) => name !== "cache.json",
          )!;
          const initialArchivePath = path.join(dir, initialArchive);
          const initialMtimeMs = 1_700_000_000_000;
          yield* fs.utimes(initialArchivePath, initialMtimeMs / 1000, initialMtimeMs / 1000);
          // Advance clock 2 hours past the archive's mtime so unrefreshed hardlinks would appear stale.
          yield* TestClock.setTime(initialMtimeMs + 2 * 60 * 60 * 1000);

          const writerA = makeFakeStore(filePath);
          const writerB = makeFakeStore(filePath);
          const loadedA = yield* writerA.read;
          const loadedB = yield* writerB.read;
          assert.isTrue(loadedA.complete);
          assert.isTrue(loadedB.complete);

          const linkedSignal = yield* Deferred.make<void>();
          const resumeA = yield* Deferred.make<void>();
          const pausedFsA: FileSystem.FileSystem = {
            ...fs,
            link: (fromPath, toPath) =>
              fs.link(fromPath, toPath).pipe(
                Effect.tap(() => Deferred.succeed(linkedSignal, undefined)),
                Effect.tap(() => Deferred.await(resumeA)),
              ),
          };

          const fiberA = yield* Effect.forkChild(
            writerA
              .write(
                new Map([
                  ["stable", loadedA.entries.get("stable")!],
                  ["active", { rows: 11, tag: "from-A" }],
                ]),
                {},
              )
              .pipe(Effect.provideService(FileSystem.FileSystem, pausedFsA)),
          );
          // Wait for either the link signal or writerA exiting early (e.g. inline fallback),
          // and always release resumeA in a finalizer so writerA never hangs if writerB fails.
          const reachedLink = yield* Effect.raceFirst(
            Deferred.await(linkedSignal).pipe(Effect.as(true)),
            Fiber.await(fiberA).pipe(Effect.as(false)),
          );
          assert.isTrue(reachedLink);
          yield* writerB
            .write(
              new Map([
                ["stable", loadedB.entries.get("stable")!],
                ["active", { rows: 12, tag: "from-B" }],
              ]),
              {},
            )
            .pipe(Effect.ensuring(Deferred.succeed(resumeA, undefined)));
          yield* Fiber.join(fiberA);

          // A healthy restart must read the manifest and its archive without NotFound.
          const afterRestart = yield* makeFakeStore(filePath).read;
          assert.isTrue(afterRestart.complete);
          assert.strictEqual(afterRestart.entries.get("stable")?.tag, "stable");
          assert.strictEqual(afterRestart.entries.get("active")?.tag, "from-A");
        }),
    );

    it.effect("round-trips Antigravity v2 archive and delta updates without rewriting base", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
        const filePath = path.join(dir, "usage-antigravity-cache-v2.json");
        const makeAgStore = () =>
          makeUsageCacheStore<CachedDatabase>({
            filePath,
            collection: "databases",
            rows: (entry) => entry.data?.candidates.length ?? 0,
            encode: (databases, extra) => encodeAntigravityUsageCache({ databases }, extra),
            decode: decodeAntigravityUsageCache,
            validateDocument: isValidAntigravityUsageCacheDocument,
          });
        const makeCandidate = (index: number) => ({
          record: {
            provider: "antigravity" as const,
            timestampMs: 1_786_000_000_000 + index * 1000,
            model: "gemini-4-neon",
            sessionId: `session-${index % 8}`,
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 50,
              cacheCreationTokens: 0,
              outputTokens: 20,
              reasoningTokens: 0,
            },
            reportedCostUsd: null,
            speed: "standard" as const,
            dedupeKey: `k-${index}`,
          },
          modelId: 1,
          modelQuality: 4,
          keys: [`k-${index}`],
          timestampQuality: 2,
        });
        const stableDb: CachedDatabase = {
          fingerprint: "1000000:1786000000000:1786000000000",
          data: {
            models: new Map([[1, "gemini-4-neon"]]),
            candidates: Array.from({ length: 8200 }, (_, i) => makeCandidate(i)),
          },
        };
        const activeDbV1: CachedDatabase = {
          fingerprint: "4096:1786000001000:1786000001000",
          data: {
            models: new Map([[1, "gemini-4-neon"]]),
            candidates: [makeCandidate(9000)],
          },
        };
        const activeDbV2: CachedDatabase = {
          fingerprint: "8192:1786000002000:1786000002000",
          data: {
            models: new Map([[1, "gemini-4-neon"]]),
            candidates: [makeCandidate(9000), makeCandidate(9001)],
          },
        };

        const store = makeAgStore();
        yield* store.write(
          new Map([
            ["/tmp/stable.db", stableDb],
            ["/tmp/active.db", activeDbV1],
          ]),
          {},
        );
        const before = yield* fs.readDirectory(dir);
        const baseName = before.find((n) => n !== "usage-antigravity-cache-v2.json")!;
        const baseStat = yield* fs.stat(path.join(dir, baseName));

        yield* store.write(
          new Map([
            ["/tmp/stable.db", stableDb],
            ["/tmp/active.db", activeDbV2],
          ]),
          {},
        );
        const after = yield* fs.readDirectory(dir);
        const nextBaseName = after.find((n) => n !== "usage-antigravity-cache-v2.json")!;
        const nextBaseStat = yield* fs.stat(path.join(dir, nextBaseName));
        const deltaStat = yield* fs.stat(filePath);
        assert.deepStrictEqual(nextBaseStat.ino, baseStat.ino);
        assert.isBelow(Number(deltaStat.size), 8 * 1024);

        const reloaded = yield* makeAgStore().read;
        assert.isTrue(reloaded.complete);
        assert.strictEqual(reloaded.entries.get("/tmp/stable.db")?.data?.candidates.length, 8200);
        assert.strictEqual(reloaded.entries.get("/tmp/active.db")?.data?.candidates.length, 2);
      }),
    );
  });
});
