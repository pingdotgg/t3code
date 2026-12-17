import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeFileReader } from "./claudeFileRead.ts";

const regularFile = { type: "File", size: 12n, blocks: Option.some(8n) };

/** A file system where the named files never finish reading until their gate opens. */
const makeFileSystem = Effect.fn(function* (
  stuck: ReadonlyArray<string>,
  info: Record<string, object> = {},
) {
  const gates = new Map<string, Deferred.Deferred<void>>();
  for (const filePath of stuck) gates.set(filePath, yield* Deferred.make<void>());
  const reads: Array<string> = [];
  const fileSystem = FileSystem.makeNoop({
    stat: (filePath) =>
      Effect.succeed({ ...regularFile, ...info[filePath] } as FileSystem.File.Info),
    readFileString: (filePath) => {
      reads.push(filePath);
      const gate = gates.get(filePath);
      return (gate === undefined ? Effect.void : Deferred.await(gate)).pipe(
        Effect.as(`contents of ${filePath}`),
      );
    },
  });
  const release = (filePath: string) => Deferred.succeed(gates.get(filePath)!, undefined);
  return { fileSystem, reads, release };
});

const reason = (read: ReturnType<ReturnType<typeof makeClaudeFileReader>>) =>
  read.pipe(
    Effect.flip,
    Effect.map((error) => (error._tag === "ClaudeFileUnreadableError" ? error.reason : error._tag)),
  );

describe("readClaudeFileString", () => {
  it.effect(
    "opens an evicted iCloud file only for a required read, and never a non-regular file",
    () =>
      Effect.gen(function* () {
        const read = makeClaudeFileReader();
        const { fileSystem, reads } = yield* makeFileSystem([], {
          "/repo/.claude/settings.local.json": { size: 5263n, blocks: Option.some(0n) },
          "/repo/.claude/settings.json": { type: "FIFO" },
          "/repo/.claude/empty.json": { size: 0n, blocks: Option.some(0n) },
        });

        assert.strictEqual(
          yield* reason(read(fileSystem, "/repo/.claude/settings.local.json")),
          "cloud-placeholder",
        );
        assert.strictEqual(
          yield* reason(read(fileSystem, "/repo/.claude/settings.json")),
          "not-a-file",
        );
        yield* read(fileSystem, "/repo/.claude/empty.json");
        assert.deepEqual(reads, ["/repo/.claude/empty.json"]);
        // A file the caller cannot go on without is opened, which makes macOS fetch it.
        assert.strictEqual(
          yield* read(fileSystem, "/repo/.claude/settings.local.json", { required: true }),
          "contents of /repo/.claude/settings.local.json",
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
  );

  it.effect("one file that never answers costs one read and leaves other files readable", () =>
    Effect.gen(function* () {
      const read = makeClaudeFileReader();
      const stuck = "/a/.claude/settings.local.json";
      const healthy = "/b/.claude/skills/kept/SKILL.md";
      const { fileSystem, reads, release } = yield* makeFileSystem([stuck, "/c/slow.json"]);

      const first = yield* reason(read(fileSystem, stuck)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      // Another workspace reads its own files while the first read is still outstanding.
      assert.strictEqual(yield* read(fileSystem, healthy), `contents of ${healthy}`);
      const second = yield* reason(read(fileSystem, stuck)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(
        [yield* Fiber.join(first), yield* Fiber.join(second)],
        ["stalled", "stalled"],
      );
      // Later callers neither wait for the stuck file nor take a second thread for it.
      assert.strictEqual(yield* reason(read(fileSystem, stuck)), "stalled");
      assert.strictEqual(yield* read(fileSystem, healthy), `contents of ${healthy}`);
      assert.strictEqual(reads.filter((filePath) => filePath === stuck).length, 1);

      // With the other lane busy too, a read waits for the stuck file's lane and gets it back.
      yield* read(fileSystem, "/c/slow.json").pipe(Effect.forkChild({ startImmediately: true }));
      const queued = yield* read(fileSystem, healthy).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* release(stuck);
      assert.strictEqual(yield* Fiber.join(queued), `contents of ${healthy}`);
      assert.strictEqual(yield* read(fileSystem, stuck), `contents of ${stuck}`);
      yield* release("/c/slow.json");
    }),
  );

  it.effect("two optional files that never answer leave required files readable", () =>
    Effect.gen(function* () {
      const read = makeClaudeFileReader();
      const { fileSystem, reads, release } = yield* makeFileSystem(["/a/one.json", "/a/two.json"]);

      const stalled = yield* Effect.forEach(
        ["/a/one.json", "/a/two.json"],
        (filePath) => reason(read(fileSystem, filePath)),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Fiber.join(stalled), ["stalled", "stalled"]);

      // Other optional reads fail at once, without taking a third thread.
      assert.strictEqual(yield* reason(read(fileSystem, "/b/SKILL.md")), "stalled");
      assert.notInclude(reads, "/b/SKILL.md");
      // A turn in a healthy project still gets the launch file it cannot start without.
      assert.strictEqual(
        yield* read(fileSystem, "/c/config.json", { required: true }),
        "contents of /c/config.json",
      );
      yield* release("/a/one.json");
      yield* release("/a/two.json");
    }),
  );
});
