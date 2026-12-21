import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { writeFileStringAtomically } from "./atomicWrite.ts";
import * as HostProcess from "./HostProcess.ts";

const NOW_SECONDS = 10 * 60 * 60;
const NOW_MS = NOW_SECONDS * 1000;
const STALE_TIME = NOW_SECONDS - 2 * 60 * 60;
const FRESH_TIME = NOW_SECONDS - 5 * 60;

it.layer(NodeServices.layer)("writeFileStringAtomically", (it) => {
  it.effect("streams iterable contents across write batches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "cache.json");
      yield* fs.writeFileString(filePath, "a much longer previous document");
      const chunks = ["é".repeat(700_000), "🙂".repeat(400_000), "end"];

      yield* writeFileStringAtomically({ filePath, contents: chunks.values() });

      assert.strictEqual(yield* fs.readFileString(filePath), chunks.join(""));
      assert.deepStrictEqual(yield* fs.readDirectory(root), ["cache.json"]);
    }),
  );

  it.effect("keeps a symlinked file linked and rewrites its destination", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const destination = path.join(root, "dotfiles", "settings.json");
      const link = path.join(root, "home", "settings.json");
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* fs.writeFileString(destination, "before");
      yield* fs.symlink(destination, link);

      yield* writeFileStringAtomically({ filePath: link, contents: "after" });

      assert.strictEqual(yield* fs.readLink(link), destination);
      assert.strictEqual(yield* fs.readFileString(destination), "after");
    }),
  );

  it.effect("does not sweep stale directories in a symlink destination", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const dotfiles = path.join(root, "dotfiles");
      const homeDir = path.join(root, "home");
      const destination = path.join(dotfiles, "settings.json");
      const link = path.join(homeDir, "settings.json");
      const backupDir = path.join(dotfiles, "t3-write-backups");
      const abandonedDir = path.join(dotfiles, "t3-write-abandoned");
      yield* TestClock.setTime(NOW_MS);
      yield* fs.makeDirectory(backupDir, { recursive: true });
      yield* fs.makeDirectory(abandonedDir, { recursive: true });
      yield* fs.makeDirectory(homeDir, { recursive: true });
      yield* fs.writeFileString(path.join(backupDir, "important.txt"), "keep");
      yield* fs.utimes(path.join(backupDir, "important.txt"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(backupDir, STALE_TIME, STALE_TIME);
      yield* fs.writeFileString(path.join(abandonedDir, "contents.tmp"), "stale");
      yield* fs.utimes(path.join(abandonedDir, "contents.tmp"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(abandonedDir, STALE_TIME, STALE_TIME);
      yield* fs.writeFileString(destination, "before");
      yield* fs.symlink(destination, link);

      yield* writeFileStringAtomically({ filePath: link, contents: "after" });

      assert.strictEqual(yield* fs.readFileString(path.join(backupDir, "important.txt")), "keep");
      assert.strictEqual(
        yield* fs.readFileString(path.join(abandonedDir, "contents.tmp")),
        "stale",
      );
    }),
  );

  it.effect("sweeps only stale empty or regular contents.tmp atomic-write directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const managed = path.join(root, "managed");
      const externalFile = path.join(root, "external.txt");
      yield* TestClock.setTime(NOW_MS);
      yield* fs.makeDirectory(managed, { recursive: true });
      yield* fs.writeFileString(externalFile, "secret");

      const abandonedFile = path.join(managed, "t3-write-abandoned-file");
      yield* fs.makeDirectory(abandonedFile);
      yield* fs.writeFileString(path.join(abandonedFile, "contents.tmp"), "stale");
      yield* fs.utimes(path.join(abandonedFile, "contents.tmp"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(abandonedFile, STALE_TIME, STALE_TIME);

      const abandonedEmpty = path.join(managed, "t3-write-abandoned-empty");
      yield* fs.makeDirectory(abandonedEmpty);
      yield* fs.utimes(abandonedEmpty, STALE_TIME, STALE_TIME);

      const extraFile = path.join(managed, "t3-write-extra-file");
      yield* fs.makeDirectory(extraFile);
      yield* fs.writeFileString(path.join(extraFile, "contents.tmp"), "stale");
      yield* fs.writeFileString(path.join(extraFile, "extra.txt"), "keep");
      yield* fs.utimes(path.join(extraFile, "contents.tmp"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(path.join(extraFile, "extra.txt"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(extraFile, STALE_TIME, STALE_TIME);

      const withSubdir = path.join(managed, "t3-write-with-subdir");
      yield* fs.makeDirectory(path.join(withSubdir, "nested"), { recursive: true });
      yield* fs.writeFileString(path.join(withSubdir, "nested", "keep.txt"), "keep");
      yield* fs.utimes(path.join(withSubdir, "nested"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(withSubdir, STALE_TIME, STALE_TIME);

      const dirPayload = path.join(managed, "t3-write-dir-payload");
      yield* fs.makeDirectory(path.join(dirPayload, "contents.tmp"), { recursive: true });
      yield* fs.writeFileString(path.join(dirPayload, "contents.tmp", "keep.txt"), "keep");
      yield* fs.utimes(path.join(dirPayload, "contents.tmp"), STALE_TIME, STALE_TIME);
      yield* fs.utimes(dirPayload, STALE_TIME, STALE_TIME);

      const symlinkPayload = path.join(managed, "t3-write-symlink-payload");
      yield* fs.makeDirectory(symlinkPayload);
      yield* fs.symlink(externalFile, path.join(symlinkPayload, "contents.tmp"));
      yield* fs.utimes(symlinkPayload, STALE_TIME, STALE_TIME);

      const freshPayload = path.join(managed, "t3-write-fresh-payload");
      yield* fs.makeDirectory(freshPayload);
      yield* fs.writeFileString(path.join(freshPayload, "contents.tmp"), "streaming");
      yield* fs.utimes(path.join(freshPayload, "contents.tmp"), FRESH_TIME, FRESH_TIME);
      yield* fs.utimes(freshPayload, STALE_TIME, STALE_TIME);

      yield* writeFileStringAtomically({
        filePath: path.join(managed, "cache.json"),
        contents: "ok",
      });

      assert.isFalse(yield* fs.exists(abandonedFile));
      assert.isFalse(yield* fs.exists(abandonedEmpty));
      assert.strictEqual(yield* fs.readFileString(path.join(extraFile, "extra.txt")), "keep");
      assert.strictEqual(
        yield* fs.readFileString(path.join(withSubdir, "nested", "keep.txt")),
        "keep",
      );
      assert.strictEqual(
        yield* fs.readFileString(path.join(dirPayload, "contents.tmp", "keep.txt")),
        "keep",
      );
      assert.strictEqual(
        yield* fs.readLink(path.join(symlinkPayload, "contents.tmp")),
        externalFile,
      );
      assert.strictEqual(
        yield* fs.readFileString(path.join(freshPayload, "contents.tmp")),
        "streaming",
      );
    }),
  );

  it.effect("preserves an in-flight write whose temp directory ages past the stale threshold", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* TestClock.setTime(NOW_MS);

      const pausingFs = FileSystem.make({
        ...fs,
        rename: (from, to) =>
          Effect.gen(function* () {
            yield* fs.utimes(from, STALE_TIME, STALE_TIME);
            yield* fs.utimes(path.dirname(from), STALE_TIME, STALE_TIME);
            yield* Deferred.succeed(paused, undefined);
            yield* Deferred.await(resume);
            return yield* fs.rename(from, to);
          }),
      });

      const writerA = yield* writeFileStringAtomically({
        filePath: path.join(root, "a.json"),
        contents: "A",
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, pausingFs),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(paused);
      yield* writeFileStringAtomically({
        filePath: path.join(root, "b.json"),
        contents: "B",
      });
      yield* Deferred.succeed(resume, undefined);

      assert.isTrue(Exit.isSuccess(yield* Fiber.join(writerA)));
      assert.strictEqual(yield* fs.readFileString(path.join(root, "a.json")), "A");
      assert.strictEqual(yield* fs.readFileString(path.join(root, "b.json")), "B");
      assert.deepStrictEqual((yield* fs.readDirectory(root)).toSorted(), ["a.json", "b.json"]);
    }),
  );

  it.effect("does not replace a newer save that landed while the lock was held", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      yield* fs.writeFileString(filePath, "before");
      const firstAttempt = yield* Deferred.make<void>();
      let attempts = 0;
      const lockedOnce = FileSystem.make({
        ...fs,
        rename: (from, to) =>
          Effect.suspend(() => {
            attempts += 1;
            return attempts === 1
              ? Deferred.succeed(firstAttempt, undefined).pipe(
                  Effect.andThen(Effect.fail(renameError("EBUSY", to))),
                )
              : fs.rename(from, to);
          }),
      });

      const stale = yield* writeFileStringAtomically({ filePath, contents: "stale" }).pipe(
        Effect.provideService(FileSystem.FileSystem, lockedOnce),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttempt);
      yield* writeFileStringAtomically({ filePath, contents: "newer" });

      yield* TestClock.adjust("100 millis");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(stale)));
      assert.strictEqual(yield* fs.readFileString(filePath), "newer");
      assert.deepStrictEqual(yield* fs.readDirectory(root), ["settings.json"]);
    }),
  );

  // Read-only and unreadable targets still save, since the mode lands after the temp file opens.
  it.effect.each(HostProcess.Platform.defaultValue() === "win32" ? [] : ["644", "444", "000"])(
    "keeps the %s permissions of the file it replaces",
    (octal) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        const mode = Number.parseInt(octal, 8);
        yield* fs.writeFileString(filePath, "before");
        yield* fs.chmod(filePath, mode);

        yield* writeFileStringAtomically({ filePath, contents: "after" });

        assert.strictEqual((yield* fs.stat(filePath)).mode & 0o777, mode);
        yield* fs.chmod(filePath, 0o600);
        assert.strictEqual(yield* fs.readFileString(filePath), "after");
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "creates a new file readable only by its owner",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");

        yield* writeFileStringAtomically({ filePath, contents: "fresh" });

        assert.strictEqual(((yield* fs.stat(filePath)).mode & 0o777).toString(8), "600");
      }),
  );

  it.effect("syncs the contents before the rename and the directory after it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      const events: Array<string> = [];
      const recording = FileSystem.make({
        ...fs,
        open: (openedPath, options) =>
          fs.open(openedPath, options).pipe(
            // The real handle keeps its methods on its prototype, so it is extended, not spread.
            Effect.map((file): FileSystem.File =>
              Object.create(file, {
                sync: {
                  value: file.sync.pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        events.push(openedPath === root ? "sync directory" : "sync temp file");
                      }),
                    ),
                  ),
                },
              }),
            ),
          ),
        rename: (from, to) =>
          fs
            .rename(from, to)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  events.push(from === filePath ? "rename target" : "rename temp file"),
                ),
              ),
            ),
      });

      yield* writeFileStringAtomically({ filePath, contents: "after" }).pipe(
        Effect.provideService(FileSystem.FileSystem, recording),
      );

      assert.strictEqual(yield* fs.readFileString(filePath), "after");
      // Windows cannot open a directory to sync it.
      assert.deepStrictEqual(
        events,
        HostProcess.Platform.defaultValue() === "win32"
          ? ["sync temp file", "rename temp file"]
          : ["sync temp file", "rename temp file", "sync directory"],
      );
    }),
  );
});

const renameError = (code: string, path: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "rename",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`${code}, rename`), { code }),
  });
