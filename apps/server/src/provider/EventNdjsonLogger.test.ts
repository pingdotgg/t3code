// oxlint-disable effecttsgo/node-builtin-import -- reads, truncates and lists the log files the logger wrote, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeEventNdjsonLogStore } from "./EventNdjsonLogger.ts";
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"before-close"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"after-close"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps accepting a bounded burst in order while a threshold append is stalled", () => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            entered.open.pipe(
              Effect.andThen(resume.await),
              Effect.andThen(fs.writeFile(path, data, options)),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => resume.open.pipe(Effect.andThen(store.close())));
      const native = store.logger("native");
      const canonical = store.logger("canonical");
      const thread = ThreadId.make("shared");
      const other = ThreadId.make("other");
      const body = "x".repeat(32 * 1024);
      const fork = Effect.forkChild({ startImmediately: true });

      // The first 32 records trigger the 1 MiB flush. Small records then fill the waiting batch.
      for (let id = 0; id < 31; id++) yield* native.write({ id, body }, thread);
      const trigger = yield* native.write({ id: 31, body }, thread).pipe(fork);
      yield* entered.await;
      const concurrent = yield* canonical.write({ id: 0 }, other).pipe(fork);
      assert.isDefined(concurrent.pollUnsafe(), "another thread waited for the blocked append");
      assert.isDefined(trigger.pollUnsafe(), "the threshold write waited for its own append");

      const expectedIds = Array.from({ length: 32 + 1024 - 1 }, (_, id) => id);
      for (let id = 32; id < expectedIds.length + 8; id++) yield* canonical.write({ id }, thread);
      const closing = yield* store.close().pipe(fork);
      assert.isUndefined(closing.pollUnsafe());
      yield* native.write({ id: "after-close" }, thread);
      yield* resume.open;
      yield* Fiber.join(closing);

      const ids = (segment: ThreadId) =>
        NodeFS.readFileSync(ownedLogPath(basePath, segment), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeRecord(parseLogLine(line).payload).id);
      assert.deepEqual(warnings, [["provider event log buffer full", { droppedRecords: 8 }]]);
      assert.deepEqual(ids(other), [0]);
      assert.deepEqual(ids(thread), expectedIds);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])));
  });

  it.effect("flushes a small batch on the default timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const appended = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data, options).pipe(Effect.tap(() => appended.open)),
        }),
      );
      yield* Effect.addFinalizer(() => store.close());
      yield* store.logger("native").write({ id: 1 }, ThreadId.make("timer"));
      yield* TestClock.adjust("1 second");
      yield* appended.await;
      const contents = yield* fs.readFileString(ownedLogPath(basePath, "timer"));
      assert.equal(parseLogLine(contents.trim()).payload, '{"id":1}');
    }),
  );

  it.effect("summarizes large histories without reading their items", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const turns = Array.from({ length: 10_000 });
      Object.defineProperty(turns, 0, {
        get: () => {
          throw new Error("history must not be serialized");
        },
      });

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.id", 42);
        assert.nestedPropertyVal(record, "event.payload.result.thread.id", "native-thread");
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        const threadId = ThreadId.make("large-error");
        const failure = {
          method: "error",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            error: { message: "The provider is unavailable.", code: "overloaded" },
            output: "x".repeat(128 * 1_024),
          },
        };
        yield* logger.write(failure, threadId);
        yield* logger.write({ id: "escaped", output: "\u0000".repeat(20_000) }, threadId);
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
        const records = contents
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
        assert.equal(records.length, 2);
        assert.nestedPropertyVal(records[0], "params.threadId", "native-thread");
        assert.nestedPropertyVal(records[0], "params.turnId", "native-turn");
        assert.nestedPropertyVal(
          records[0],
          "params.error.message",
          "The provider is unavailable.",
        );
        assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
        assert.propertyVal(records[1], "id", "escaped");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          maxBytes: 120,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const native = store.logger("native");
        const canonical = store.logger("canonical");

        for (let index = 0; index < 10; index += 1) {
          const logger = index % 2 === 0 ? native : canonical;
          yield* logger.write(
            {
              type: "session.started",
              threadId: "provider-thread-rotate",
              id: `evt-${index}`,
              payload: "x".repeat(40),
            },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* store.close();

        const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
        const matchingFiles = NodeFS.readdirSync(tempDir)
          .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
          .toSorted();

        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.1`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.3`),
          false,
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const finishedPath = ownedLogPath(basePath, "finished");
      const activePath = ownedLogPath(basePath, "active");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          batchWindowMs: 0,
        });
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), true);
        NodeFS.truncateSync(finishedPath, 512 * 1024 * 1024 + 1);

        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), false);
        assert.equal(NodeFS.existsSync(activePath), true);

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  const eacces = () => Object.assign(new Error("denied"), { code: "EACCES" });
  const writeLog = (dir: string, name: string, size: number, mtimeSec?: number) => {
    const p = NodePath.join(dir, name);
    NodeFS.writeFileSync(p, "");
    if (size) NodeFS.truncateSync(p, size);
    if (mtimeSec !== undefined) NodeFS.utimesSync(p, mtimeSec, mtimeSec);
    return p;
  };
  const runRetention = <A, E, R>(body: (dir: string, warn: string[]) => Effect.Effect<A, E, R>) => {
    const warnings: string[] = [];
    const log = Logger.make(({ message }) =>
      warnings.push((message as [string, { filePath: string }])[1].filePath),
    );
    return Effect.acquireUseRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"))),
      (dir) => body(dir, warnings),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    ).pipe(Effect.provide(Logger.layer([log])));
  };
  const spyRm = (blocked: string, shouldFail: () => boolean) => {
    const real = NodeFS.promises.rm.bind(NodeFS.promises);
    return vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (p, opts) => {
      if (String(p) === blocked && shouldFail()) throw eacces();
      await real(p, opts);
    });
  };
  const closeStore = (dir: string) =>
    Effect.flatMap(makeEventNdjsonLogStore(NodePath.join(dir, "events.log")), (s) => s.close());

  it.effect("probes concurrently with deterministic failure order and prefix pre-filter", () =>
    runRetention((dir, warnings) =>
      Effect.gen(function* () {
        for (const n of ["a", "b", "c", "d"]) writeLog(dir, `events.${n}.log`, 0);
        NodeFS.writeFileSync(NodePath.join(dir, "legacy.log"), "[2026-01-01] NTIVE: {}\n");
        NodeFS.writeFileSync(NodePath.join(dir, "notes.txt"), "ignore");
        const [firstFail, secondFail] = NodeFS.readdirSync(dir)
          .filter((name) => /^events\.[ab]\.log$/.test(name))
          .map((name) => NodePath.join(dir, name));
        const opened: string[] = [];
        const realOpen = NodeFS.promises.open.bind(NodeFS.promises);
        const realStat = NodeFS.promises.stat.bind(NodeFS.promises);
        let inFlight = 0;
        let maxInFlight = 0;
        const gate = Promise.withResolvers<void>();
        const first = Promise.withResolvers<void>();
        using _open = vi.spyOn(NodeFS.promises, "open").mockImplementation((path, ...args) => {
          opened.push(NodePath.basename(String(path)));
          return realOpen(path, ...args);
        });
        using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (path, opts) => {
          if ((maxInFlight = Math.max(maxInFlight, ++inFlight)) >= 2) gate.resolve();
          try {
            await gate.promise;
            if (String(path) === firstFail) await first.promise;
            else if (String(path) === secondFail) first.resolve();
            else return await realStat(path, opts);
            throw eacces();
          } finally {
            inFlight -= 1;
          }
        });
        yield* closeStore(dir);
        assert.isAtLeast(maxInFlight, 2);
        assert.deepEqual(opened, ["legacy.log"]);
        assert.deepEqual(warnings, [firstFail, secondFail]);
      }),
    ),
  );

  it.effect("deletes expired sidecar groups concurrently in payload-before-journal order", () =>
    runRetention((dir) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("16 days");
        const oldSec = Math.floor((yield* Clock.currentTimeMillis) / 1_000) - 15 * 86_400;
        const stems = ["events.one.log", "events.two.log"];
        for (const s of stems)
          for (const x of ["", ".1", ".rotating", ".rotating.json"])
            writeLog(dir, `${s}${x}`, 1, oldSec);
        const realRm = NodeFS.promises.rm.bind(NodeFS.promises);
        const order: Record<string, string[]> = {};
        let inFlight = 0;
        let maxInFlight = 0;
        const gate = Promise.withResolvers<void>();
        using _rm = vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (path, opts) => {
          const name = NodePath.basename(String(path));
          (order[name.replace(/(?:\.1|\.rotating(?:\.json)?)$/, "")] ??= []).push(name);
          if ((maxInFlight = Math.max(maxInFlight, ++inFlight)) >= 2) gate.resolve();
          try {
            if (maxInFlight < 2) await gate.promise;
            await realRm(path, opts);
          } finally {
            inFlight -= 1;
          }
        });
        yield* closeStore(dir);
        assert.isAtLeast(maxInFlight, 2);
        for (const s of stems)
          assert.deepEqual(order[s]?.slice(-2), [`${s}.rotating`, `${s}.rotating.json`]);
        assert.deepEqual(NodeFS.readdirSync(dir), []);
      }),
    ),
  );

  it.effect("evicts the next oldest over-budget file when an earlier removal fails", () =>
    runRetention((dir, warnings) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("16 days");
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        for (let i = 0; i < 5; i++)
          writeLog(dir, `events.f${i}.log`, 200 * 1024 * 1024, now - (5 - i) * 86_400);
        const blocked = NodePath.join(dir, "events.f0.log");
        using _rm = spyRm(blocked, () => true);
        yield* closeStore(dir);
        assert.deepEqual(NodeFS.readdirSync(dir).toSorted(), ["events.f0.log", "events.f4.log"]);
        assert.deepEqual(warnings, [blocked]);
      }),
    ),
  );

  it.effect("retries failed expired sidecar group on over-budget pass", () =>
    Effect.forEach([false, true], (transient) =>
      runRetention((dir, warnings) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("16 days");
          const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
          const mib = 1024 * 1024;
          writeLog(dir, "events.old.log", 100 * mib, now - 15 * 86_400);
          const blocked = writeLog(dir, "events.old.log.rotating", 200 * mib, now - 15 * 86_400);
          writeLog(dir, "events.old.log.rotating.json", 1024, now - 15 * 86_400);
          writeLog(dir, "events.f1.log", 200 * mib, now - 2 * 86_400);
          writeLog(dir, "events.f2.log", 200 * mib, now - 86_400);
          let tries = 0;
          using _rm = spyRm(blocked, () => !transient || tries++ === 0);
          yield* closeStore(dir);
          const kept = transient
            ? ["events.f1.log", "events.f2.log"]
            : ["events.f2.log", "events.old.log.rotating", "events.old.log.rotating.json"];
          assert.deepEqual(NodeFS.readdirSync(dir).toSorted(), kept);
          assert.deepEqual(warnings, transient ? [blocked] : [blocked, blocked]);
        }),
      ),
    ),
  );
});
