import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import { claudeTaskOutputRoot, tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";

const SESSION_ID = "0c91bb28-9e89-4889-bd22-3de9880233d3";
const TASK_ID = "bk6xreeye";

const makeTaskFile = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-task-output-" });
  const ownDir = path.join(root, "-private-tmp-project");
  const projectDir = yield* Ref.make(ownDir);
  const tasks = path.join(ownDir, SESSION_ID, "tasks");
  return { root, projectDir, tasks, file: path.join(tasks, `${TASK_ID}.output`) };
});

// TestClock cannot interleave with real filesystem I/O; tests that wait on a poll use the live clock.
describe("tailClaudeTaskOutput", () => {
  it.live("follows a file that appears after the task starts, across split characters", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, projectDir, tasks, file } = yield* makeTaskFile;
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          projectDir,
          fallbackRoots: Effect.succeed([]),
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.forkScoped);

        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        // Split the two-byte é across writes.
        const encoded = new TextEncoder().encode("café 1\n");
        yield* fileSystem.writeFile(file, encoded.subarray(0, 4));
        assert.equal(yield* Queue.take(chunks), "caf");

        yield* fileSystem.writeFile(file, encoded);
        assert.equal(yield* Queue.take(chunks), "é 1\n");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("skips ahead when the command writes faster than it is read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, projectDir, tasks, file } = yield* makeTaskFile;
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(file, "start\n");
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          projectDir,
          fallbackRoots: Effect.die("settings are read only when the file is missing"),
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.forkScoped);
        assert.equal(yield* Queue.take(chunks), "start\n");

        // The skip lands on the second byte of a two-byte é.
        yield* fileSystem.writeFileString(file, `start\n${"é\n".repeat(1_000_000)}end.\n`);
        const flooded = yield* Queue.take(chunks);
        assert.isAtMost(flooded.length, 256 * 1024 + 1);
        assert.equal(flooded.slice(0, 3), "\n\né");
        assert.isTrue(flooded.endsWith("é\nend.\n"));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "searches the other checkouts' folders once, then goes straight to the one it found",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { root, projectDir } = yield* makeTaskFile;
          const tasks = path.join(root, "-hashed-project", SESSION_ID, "tasks");
          yield* fileSystem.makeDirectory(tasks, { recursive: true });
          for (const other of ["-another-checkout", "-zz-checkout"]) {
            yield* fileSystem.makeDirectory(path.join(root, other));
          }
          yield* fileSystem.writeFileString(path.join(tasks, "first.output"), "first\n");
          yield* fileSystem.writeFileString(path.join(tasks, "second.output"), "second\n");
          const searches: Array<string> = [];
          const lookups = yield* Queue.unbounded<string>();
          const tail = Effect.fnUntraced(function* (taskId: string) {
            const chunks: Array<string> = [];
            const stop = yield* Deferred.make<void>();
            const fiber = yield* tailClaudeTaskOutput({
              root,
              projectDir,
              fallbackRoots: Effect.succeed([]),
              sessionId: SESSION_ID,
              taskId,
              stop,
              onChunk: (chunk) => Effect.sync(() => chunks.push(chunk)),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fileSystem,
                exists: (file) =>
                  Queue.offer(lookups, file).pipe(Effect.andThen(fileSystem.exists(file))),
                readDirectoryEntries: (directory) =>
                  Effect.suspend(() => {
                    searches.push(taskId);
                    return fileSystem.readDirectoryEntries(directory);
                  }),
              }),
              Effect.forkScoped,
            );
            return { chunks, stop, fiber };
          });

          for (const [taskId, text] of [
            ["first", "first\n"],
            ["second", "second\n"],
          ] as const) {
            const { chunks, stop, fiber } = yield* tail(taskId);
            yield* Deferred.succeed(stop, undefined);
            yield* Fiber.join(fiber);
            assert.deepEqual(chunks, [text]);
          }
          assert.deepEqual(searches, ["first"]);

          // Later polls for a file that never appears look in one folder only.
          yield* Queue.takeAll(lookups);
          const never = yield* tail("never");
          const expected = path.join(tasks, "never.output");
          for (let polls = 0; polls < 4;) if ((yield* Queue.take(lookups)) === expected) polls += 1;
          yield* Deferred.succeed(never.stop, undefined);
          yield* Fiber.join(never.fiber);
          assert.deepEqual(searches, ["first", "never"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("claudeTaskOutputRoot", () => {
  it.effect.skipIf(process.getuid === undefined)(
    "uses the temp dir Claude Code resolves from its environment on each platform",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const user = `claude-${process.getuid?.()}`;
        const root = (
          environment: Record<string, string>,
          platform: NodeJS.Platform,
          cwd: string | null = null,
        ) => claudeTaskOutputRoot(environment, path, cwd, platform);
        assert.equal(root({ TMPDIR: "/var/folders/x/T/" }, "linux"), `/var/folders/x/T/${user}`);
        assert.equal(root({ TMP: "/tmp/user/1000" }, "linux"), `/tmp/user/1000/${user}`);
        assert.equal(root({}, "linux"), `/tmp/${user}`);
        assert.equal(root({ TMPDIR: "/var/folders/x/T/" }, "darwin"), `/tmp/${user}`);
        assert.equal(
          root({ CLAUDE_CODE_TMPDIR: "/srv/claude", TMPDIR: "/var/folders/x/T/" }, "linux"),
          `/srv/claude/${user}`,
        );
        assert.equal(
          root({ CLAUDE_CODE_TMPDIR: "/srv/claude", TMPDIR: "/var/folders/x/T/" }, "darwin"),
          `/srv/claude/${user}`,
        );
        assert.equal(
          root({ TMPDIR: "tmp" }, "linux", "/work/project"),
          `/work/project/tmp/${user}`,
        );
        assert.equal(
          root({ CLAUDE_CODE_TMPDIR: "../claude" }, "darwin", "/work/project"),
          `/work/claude/${user}`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the folder Claude Code names without a uid on Windows, from TEMP only", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const temp = "C:\\Users\\me\\AppData\\Local\\Temp";
      const root = (environment: Record<string, string>, cwd: string | null = null) =>
        claudeTaskOutputRoot(environment, path, cwd, "win32");
      assert.equal(root({ TEMP: temp }), `${temp}\\claude`);
      assert.equal(root({ TEMP: `${temp}\\` }), `${temp}\\claude`);
      // Claude Code ignores TMP and TMPDIR on Windows, and so does this.
      assert.equal(root({ TEMP: temp, TMP: "D:\\other", TMPDIR: "/tmp" }), `${temp}\\claude`);
      assert.isUndefined(root({ TMP: "D:\\other", TMPDIR: "/tmp" }));
      assert.isUndefined(root({}));
      assert.equal(
        root({ CLAUDE_CODE_TMPDIR: "D:\\claude-tmp", TEMP: temp }),
        "D:\\claude-tmp\\claude",
      );
      assert.equal(
        root({ CLAUDE_CODE_TMPDIR: "reltmp", TEMP: temp }, "C:\\work\\project"),
        "C:\\work\\project\\reltmp\\claude",
      );
    }).pipe(Effect.provide(NodePath.layerWin32)),
  );
});
