import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import * as Files from "./ProjectFileSyncFiles.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const listing: string[] = [];
  const service = yield* Files.ProjectFileSyncFiles.pipe(
    Effect.provide(
      Files.layer.pipe(
        Layer.provide(
          Layer.mock(VcsDriver.VcsDriver)({
            checkpoints: {
              captureCheckpoint: () => Effect.die("unused"),
              hasCheckpointRef: () => Effect.die("unused"),
              restoreCheckpoint: () => Effect.die("unused"),
              diffCheckpoints: () => Effect.die("unused"),
              listAuthoredPaths: () => Effect.die("unused"),
              deleteCheckpointRefs: () => Effect.die("unused"),
            },
            filterIgnoredPaths: (_root, paths) => Effect.succeed(paths),
            listWorkspaceFiles: () =>
              Effect.succeed({
                paths: listing,
                truncated: false,
                freshness: {
                  source: "live-local",
                  observedAt: DateTime.makeUnsafe(0),
                  expiresAt: Option.none(),
                },
              }),
          }),
        ),
      ),
    ),
  );
  return { fs, root, listing, service, path: yield* Path.Path };
});

describe("ProjectFileSyncFiles", () => {
  it.effect("copies binary bytes, rejects stale writes, and propagates a deletion", () =>
    Effect.gen(function* () {
      const { root, service, fs, path } = yield* fixture;
      const contentBase64 = Buffer.from([0, 255, 1, 13, 10]).toString("base64");
      const first = yield* service.write(root, {
        path: "nested/data.bin",
        contentBase64,
        expectedHash: null,
      });
      expect(first.applied).toBe(true);
      expect((yield* service.read(root, "nested/data.bin")).contentBase64).toBe(contentBase64);
      yield* fs.writeFileString(path.join(root, "nested/data.bin"), "newer");
      expect(
        (yield* service.write(root, {
          path: "nested/data.bin",
          contentBase64: null,
          expectedHash: first.hash,
        })).applied,
      ).toBe(false);
      const latest = yield* service.read(root, "nested/data.bin");
      expect(
        (yield* service.write(root, {
          path: latest.path,
          contentBase64: null,
          expectedHash: latest.hash,
        })).applied,
      ).toBe(true);
      expect((yield* service.read(root, latest.path)).hash).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps cursor responses empty until files change and reports missing tracked files",
    () =>
      Effect.gen(function* () {
        const { root, service, fs, path, listing } = yield* fixture;
        listing.push("a.txt");
        yield* fs.writeFileString(path.join(root, "a.txt"), "one");
        const initial = yield* service.changes(root, null);
        expect(initial.entries).toHaveLength(1);
        expect((yield* service.changes(root, initial.cursor)).full).toBe(false);
        yield* fs.remove(path.join(root, "a.txt"));
        yield* TestClock.adjust("30 seconds");
        const removed = yield* service.changes(root, initial.cursor);
        expect(removed.full).toBe(true);
        expect(removed.entries).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses symlink traversal and case collisions", () =>
    Effect.gen(function* () {
      const { root, service, fs, path, listing } = yield* fixture;
      const outside = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(outside, "secret"), "untouched");
      yield* fs.symlink(outside, path.join(root, "link"));
      expect((yield* Effect.result(service.read(root, "link/secret")))._tag).toBe("Failure");
      expect(
        (yield* Effect.result(
          service.write(root, { path: "link/secret", contentBase64: "eA==", expectedHash: null }),
        ))._tag,
      ).toBe("Failure");
      listing.push("A.txt", "a.txt");
      expect((yield* Effect.result(service.changes(root, null)))._tag).toBe("Failure");
      expect(yield* fs.readFileString(path.join(outside, "secret"))).toBe("untouched");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
