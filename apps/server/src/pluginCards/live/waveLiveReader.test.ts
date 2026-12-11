import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import { makeWaveLiveReader } from "./waveLiveReader.ts";

const processOutput = (stdout: string, code: number | null): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  timedOut: code === null,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const livePart = (dir: string, part: string, alive = true) => ({
  runId: `run-${part}`,
  runStartedAt: "2026-11-21T11:00:00Z",
  alive,
  part,
  wave: 0,
  dir,
  complete: false,
  children: [],
  gate: null,
  phases: [],
});

const liveOutput = (...parts: ReadonlyArray<ReturnType<typeof livePart>>) =>
  processOutput(JSON.stringify({ schema: "mc/1", parts }), 0);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wave-live-reader-" });
  const procRoot = path.join(root, "proc");
  const a = path.join(root, "part-a");
  const b = path.join(root, "part-b");
  const workFile = (worktree: string, name: string) => path.join(worktree, ".claude", "work", name);
  const waveFile = (worktree: string) => workFile(worktree, "wave-run-1.json");
  const write = Effect.fn("WaveLiveReaderTest.write")(function* (file: string, content = "{}") {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, content);
  });

  const calls: Array<ProcessRunner.ProcessRunInput> = [];
  const warnings: Array<unknown> = [];
  const outputs = new Map<
    string,
    Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>
  >();
  const runner: ProcessRunner.ProcessRunner["Service"] = {
    run: (input) => {
      calls.push(input);
      return outputs.get(input.cwd ?? "") ?? Effect.succeed(processOutput("", 1));
    },
  };
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  const makeReader = makeWaveLiveReader({ procRoot }).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const reader = yield* makeReader;
  const setParts = (worktree: string, ...parts: ReadonlyArray<ReturnType<typeof livePart>>) =>
    outputs.set(worktree, Effect.succeed(liveOutput(...parts)));
  const read = (worktrees: ReadonlyArray<string>) =>
    reader
      .read(worktrees)
      .pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  const calledWorktrees = () => calls.map((call) => call.cwd).toSorted();

  return {
    fs,
    path,
    root,
    procRoot,
    a,
    b,
    workFile,
    waveFile,
    write,
    calls,
    warnings,
    outputs,
    setParts,
    makeReader,
    read,
    calledWorktrees,
  };
});

it.layer(NodeServices.layer)("wave live reader", (it) => {
  it.effect("reads each requested worktree once with the read-only dp command", () =>
    Effect.gen(function* () {
      const { a, b, calls, read, setParts, warnings, waveFile, write } = yield* fixture;
      const partA = livePart(a, "part-a");
      const partB = livePart(b, "part-b");
      yield* write(waveFile(a));
      yield* write(waveFile(b));
      setParts(a, partA);
      setParts(b, partB);

      assert.deepStrictEqual(
        yield* read([a, b, a]),
        new Map([
          [a, [partA]],
          [b, [partB]],
        ]),
      );
      assert.deepStrictEqual(warnings, []);
      assert.deepStrictEqual(
        calls
          .map(({ command, args, cwd, timeout }) => ({
            command,
            args,
            cwd,
            timeoutMs: timeout === undefined ? null : Duration.toMillis(timeout),
          }))
          .toSorted((left, right) => (left.cwd ?? "").localeCompare(right.cwd ?? "")),
        [
          {
            command: "dp",
            args: ["wave", "live", "--dir", a, "--json"],
            cwd: a,
            timeoutMs: 15_000,
          },
          {
            command: "dp",
            args: ["wave", "live", "--dir", b, "--json"],
            cwd: b,
            timeoutMs: 15_000,
          },
        ],
      );
    }),
  );

  it.effect("reuses unchanged results across repeated and reordered reads and subsets", () =>
    Effect.gen(function* () {
      const { a, b, calledWorktrees, read, setParts, waveFile, write, workFile } = yield* fixture;
      const partA = livePart(a, "part-a");
      const partB = livePart(b, "part-b");
      yield* write(waveFile(a));
      yield* write(waveFile(b));
      setParts(a, partA);
      setParts(b, partB);
      yield* read([a, b]);

      setParts(a, livePart(a, "unexpected"));
      yield* write(workFile(a, "unrelated.json"));
      assert.deepStrictEqual(
        yield* read([a, b]),
        new Map([
          [a, [partA]],
          [b, [partB]],
        ]),
      );
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [partA]]]));
      assert.deepStrictEqual(
        yield* read([b, a]),
        new Map([
          [a, [partA]],
          [b, [partB]],
        ]),
      );
      assert.deepStrictEqual(calledWorktrees(), [a, b]);
    }),
  );

  it.effect("keeps cache entries local to each reader instance", () =>
    Effect.gen(function* () {
      const { a, calledWorktrees, makeReader, read, setParts, waveFile, write } = yield* fixture;
      const first = livePart(a, "first");
      const second = livePart(a, "second");
      yield* write(waveFile(a));
      setParts(a, first);
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [first]]]));

      setParts(a, second);
      const reader = yield* makeReader;
      assert.deepStrictEqual(yield* reader.read([a]), new Map([[a, [second]]]));
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [first]]]));
      assert.deepStrictEqual(calledWorktrees(), [a, a]);
    }),
  );

  it.effect("shares the successful result across overlapping reads", () =>
    Effect.gen(function* () {
      const { a, fs, calledWorktrees, makeReader, outputs, waveFile, write } = yield* fixture;
      const part = livePart(a, "part-a");
      yield* write(waveFile(a));
      const info = yield* fs.stat(waveFile(a));
      // The pending runner is the only I/O boundary so both reads reach it in a fixed order.
      const reader = yield* makeReader.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(false),
          readDirectory: () => Effect.succeed(["wave-run-1.json"]),
          stat: () => Effect.succeed(info),
        }),
      );
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const overlap = yield* Deferred.make<void>();
      outputs.set(
        a,
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(liveOutput(part)),
        ),
      );

      const reads = yield* Effect.all(
        [
          reader.read([a]),
          Deferred.await(started).pipe(
            Effect.andThen(Deferred.succeed(overlap, undefined)),
            Effect.andThen(reader.read([a])),
          ),
          Deferred.await(overlap).pipe(Effect.andThen(Deferred.succeed(release, undefined))),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(reads.slice(0, 2), [new Map([[a, [part]]]), new Map([[a, [part]]])]);
      assert.deepStrictEqual(calledWorktrees(), [a]);
    }),
  );

  it.effect.each(["mtime", "size", "gate sidecar"] as const)(
    "refreshes only the changed worktree after a change in %s",
    (change) =>
      Effect.gen(function* () {
        const { a, b, fs, calledWorktrees, read, setParts, waveFile, write } = yield* fixture;
        const before = livePart(a, "before");
        const after = livePart(a, "after");
        const other = livePart(b, "part-b");
        const oldTime = 1_000;
        const newTime = 2_000;
        yield* write(waveFile(a));
        yield* write(waveFile(b));
        yield* fs.utimes(waveFile(a), oldTime, oldTime);
        setParts(a, before);
        setParts(b, other);
        assert.deepStrictEqual(
          yield* read([a, b]),
          new Map([
            [a, [before]],
            [b, [other]],
          ]),
        );

        if (change === "mtime") yield* fs.utimes(waveFile(a), oldTime, newTime);
        else if (change === "size") {
          yield* write(waveFile(a), '{"changed":true}');
          yield* fs.utimes(waveFile(a), oldTime, oldTime);
        } else yield* write(`${waveFile(a)}.gate`);
        setParts(a, after);
        assert.deepStrictEqual(
          yield* read([a, b]),
          new Map([
            [a, [after]],
            [b, [other]],
          ]),
        );
        assert.deepStrictEqual(
          yield* read([a, b]),
          new Map([
            [a, [after]],
            [b, [other]],
          ]),
        );
        assert.deepStrictEqual(calledWorktrees(), [a, a, b]);
      }),
  );

  it.effect("refreshes when an alive marker's PID exits without a file change", () =>
    Effect.gen(function* () {
      const { a, fs, path, procRoot, calledWorktrees, read, setParts, waveFile, write } =
        yield* fixture;
      const alive = livePart(a, "part-a");
      const stopped = livePart(a, "part-a", false);
      const processDir = path.join(procRoot, "4242");
      yield* write(waveFile(a));
      yield* write(`${waveFile(a)}.alive`, '{"pid":4242}');
      setParts(a, alive);
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [alive]]]));

      yield* fs.makeDirectory(processDir, { recursive: true });
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [alive]]]));
      assert.deepStrictEqual(calledWorktrees(), [a]);

      yield* fs.remove(processDir, { recursive: true });
      setParts(a, stopped);
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [stopped]]]));
      assert.deepStrictEqual(calledWorktrees(), [a, a]);
    }),
  );

  it.effect("returns empty parts without dp for missing, unrelated and non-file records", () =>
    Effect.gen(function* () {
      const { a, b, fs, calledWorktrees, read, waveFile, write, workFile } = yield* fixture;
      yield* write(workFile(b, "unrelated.json"));
      yield* fs.makeDirectory(waveFile(b));
      assert.deepStrictEqual(yield* read([]), new Map());
      assert.deepStrictEqual(
        yield* read([a, b]),
        new Map([
          [a, []],
          [b, []],
        ]),
      );
      assert.deepStrictEqual(calledWorktrees(), []);
    }),
  );

  it.effect(
    "drops stale parts when the last wave record disappears and reads a recreated record",
    () =>
      Effect.gen(function* () {
        const { a, fs, calledWorktrees, read, setParts, waveFile, write } = yield* fixture;
        const before = livePart(a, "before");
        const after = livePart(a, "after");
        const file = waveFile(a);
        const stamp = 1_000;
        yield* write(file);
        yield* fs.utimes(file, stamp, stamp);
        setParts(a, before);
        assert.deepStrictEqual(yield* read([a]), new Map([[a, [before]]]));

        yield* fs.remove(file);
        assert.deepStrictEqual(yield* read([a]), new Map([[a, []]]));
        assert.deepStrictEqual(calledWorktrees(), [a]);

        yield* write(file);
        yield* fs.utimes(file, stamp, stamp);
        setParts(a, after);
        assert.deepStrictEqual(yield* read([a]), new Map([[a, [after]]]));
        assert.deepStrictEqual(calledWorktrees(), [a, a]);
      }),
  );

  it.effect.each([
    ["a nonzero exit", processOutput('{"schema":"mc/1","parts":[]}', 1)],
    ["an invalid JSON response", processOutput("{", 0)],
    ["an invalid snapshot", processOutput('{"schema":"mc/2","parts":[]}', 0)],
    ["a missing exit code", processOutput('{"schema":"mc/1","parts":[]}', null)],
    ["empty stdout", processOutput("", 0)],
  ] as const)("keeps the previous parts and retries after %s", ([, failure]) =>
    Effect.gen(function* () {
      const { a, b, calledWorktrees, outputs, read, setParts, warnings, waveFile, write } =
        yield* fixture;
      const old = livePart(a, "before");
      const other = livePart(b, "part-b");
      yield* write(waveFile(a));
      yield* write(waveFile(b));
      setParts(a, old);
      setParts(b, other);
      yield* read([a, b]);

      yield* write(waveFile(a), '{"changed":true}');
      outputs.set(a, Effect.succeed(failure));
      assert.deepStrictEqual(
        yield* read([a, b]),
        new Map([
          [a, [old]],
          [b, [other]],
        ]),
      );
      assert.deepStrictEqual(calledWorktrees(), [a, a, b]);
      assert.includeDeepMembers(warnings, [
        ["dp wave live is unreadable for a part worktree", { worktree: a }],
      ]);

      setParts(a);
      assert.deepStrictEqual(
        yield* read([a, b]),
        new Map([
          [a, [old]],
          [b, [other]],
        ]),
      );
      assert.deepStrictEqual(calledWorktrees(), [a, a, b]);

      yield* write(waveFile(a), '{"changed":"again"}');
      assert.deepStrictEqual(
        yield* read([a, b]),
        new Map([
          [a, []],
          [b, [other]],
        ]),
      );
      assert.deepStrictEqual(calledWorktrees(), [a, a, a, b]);
      assert.deepStrictEqual(
        yield* read([a, b]),
        new Map([
          [a, []],
          [b, [other]],
        ]),
      );
      assert.deepStrictEqual(calledWorktrees(), [a, a, a, b]);
    }),
  );

  it.effect("does not re-run a failed read until the stamp changes, and warns once per stamp", () =>
    Effect.gen(function* () {
      const { a, calledWorktrees, outputs, read, setParts, warnings, waveFile, write } =
        yield* fixture;
      yield* write(waveFile(a));
      outputs.set(
        a,
        Effect.fail(
          new ProcessRunner.ProcessTimeoutError({
            command: "dp",
            argumentCount: 5,
            cwd: a,
            timeoutMs: 15_000,
          }),
        ),
      );
      const warning = ["dp wave live is unreadable for a part worktree", { worktree: a }];
      const unreadable = () =>
        warnings.filter((message) => Array.isArray(message) && message[0] === warning[0]);
      assert.deepStrictEqual(yield* read([a]), new Map([[a, []]]));
      assert.deepStrictEqual(yield* read([a]), new Map([[a, []]]));
      assert.deepStrictEqual(calledWorktrees(), [a]);
      assert.deepStrictEqual(unreadable(), [warning]);

      const recovered = livePart(a, "recovered");
      setParts(a, recovered);
      yield* write(waveFile(a), '{"changed":true}');
      assert.deepStrictEqual(yield* read([a]), new Map([[a, [recovered]]]));
      assert.deepStrictEqual(calledWorktrees(), [a, a]);
      assert.deepStrictEqual(unreadable(), [warning]);
    }),
  );
});
