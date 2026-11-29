import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId, type PluginDispatchReadiness, type PluginRunMessage } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { makeRunsSource, type RunsSource } from "./runsSource.ts";

const NOW = "2026-11-28T21:00:00.000Z";
const UPDATED = "2026-11-28T21:01:00.000Z";
const STATUS = "pair\tstatus\t--all\t--json";
const digest = (slug: string) => `pair\tdigest\t${slug}\t--json`;
const DRIVER_THREAD = ThreadId.make("driver-thread");
const SUPERVISOR_THREAD = ThreadId.make("supervisor-thread");
const PREVIOUS_THREAD = ThreadId.make("previous-thread");
const LATE_THREAD = ThreadId.make("late-thread");

const pair = (slug: string, fields: Record<string, unknown> = {}) => ({
  initiative: slug,
  dir: `/work/${slug}`,
  state: "running",
  admission: "open",
  updated_at: NOW,
  roles: {
    driver: { session_id: "driver", incarnation: 1 },
    supervisor: { session_id: "supervisor", incarnation: 1 },
  },
  ...fields,
});

const statusReply = (...pairs: ReadonlyArray<ReturnType<typeof pair>>) => ({
  v: 1,
  type: "pair-status",
  pairs,
});
const digestReply = (...flags: ReadonlyArray<string>) => ({
  v: 1,
  type: "pair-digest",
  state: "running",
  flags,
});

const ready = (status: PluginDispatchReadiness["dp"]["status"]): PluginDispatchReadiness => ({
  checkedAt: NOW,
  dp: {
    status,
    path: status === "missing" ? null : "/bin/dp",
    version: status === "incompatible" ? "0.80.0" : status === "ok" ? "0.81.0" : null,
    minimumVersion: "0.81.0",
    detail: status === "ok" ? null : `dp ${status}`,
  },
  tmux: { available: true, version: null, reason: null },
  claude: { found: true, version: null },
  messaging: { usable: false, reason: null },
  steering: {
    available: status === "ok",
    reason: status === "missing" ? "dp-missing" : status === "ok" ? null : "dp-incompatible",
  },
});

const pendingMessage: PluginRunMessage = {
  id: "note",
  slug: "alpha",
  to: "supervisor",
  text: "Review progress",
  sentText: null,
  filePath: null,
  attachmentCount: 0,
  status: "queued",
  reason: null,
  detail: null,
  targetSessionId: null,
  attempts: 0,
  createdAt: NOW,
  updatedAt: NOW,
  deliveredAt: null,
};

const setup = Effect.fn("RunsSourceTest.setup")(function* (dpStatus = ready("ok")) {
  yield* TestClock.setTime(Date.parse(NOW));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runs-source-" });
  const bin = path.join(temp, "bin");
  const initiativesRoot = path.join(temp, "workspace", "initiatives");
  const pairsDir = path.join(initiativesRoot, ".pairs");
  const liveDir = path.join(initiativesRoot, ".live");
  const pairDir = (slug: string) => path.join(pairsDir, slug);
  const events = yield* Queue.unbounded<string>();
  const readinessEvents = yield* Queue.unbounded<void>();
  const queueEvents = yield* Queue.unbounded<void>();
  const mappingEvents = yield* Queue.unbounded<void>();
  const readiness = yield* Ref.make(dpStatus);
  const messages = yield* Ref.make<ReadonlyArray<PluginRunMessage>>([]);
  const nudges: Array<string> = [];
  const lookups: Array<string> = [];
  const watched: Array<string> = [];
  const threads = new Map([
    ["driver", DRIVER_THREAD],
    ["supervisor", SUPERVISOR_THREAD],
    ["session-1", PREVIOUS_THREAD],
  ]);
  let replyNumber = 0;

  yield* fs.makeDirectory(bin);
  for (const name of ["fake-dp.sh", "pair-status.json", "pair-digest.json"]) {
    yield* fs.copyFile(
      path.join(import.meta.dirname, "fixtures", name),
      path.join(bin, name === "fake-dp.sh" ? "dp" : name),
    );
  }
  yield* fs.chmod(path.join(bin, "dp"), 0o755);
  yield* fs.writeFileString(path.join(temp, "next"), "1");

  const source = makeRunsSource({
    initiativesRoot,
    queue: {
      messagesFor: (slug) =>
        Ref.get(messages).pipe(Effect.map((all) => all.filter((m) => m.slug === slug))),
      changes: Stream.fromQueue(queueEvents),
      nudge: (slug) =>
        Effect.sync(() => {
          nudges.push(slug);
        }),
    },
    readiness: { current: Ref.get(readiness), changes: Stream.fromQueue(readinessEvents) },
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, temp),
    Effect.provideService(HostProcess.Environment, {
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_DP_DIR: temp,
      DISPATCH_INITIATIVES_ROOT: initiativesRoot,
    }),
    Effect.provideService(
      PluginThreadIndex,
      PluginThreadIndex.of({
        threadForClaudeSession: (sessionId) =>
          Effect.sync(() => {
            lookups.push(sessionId);
            return threads.get(sessionId) ?? null;
          }),
        threadsForDir: () => Effect.succeed([]),
        threadForPid: () => Effect.succeed(null),
        claudeTranscript: () => Effect.succeed(null),
        decisionLookup: Effect.succeed({
          checkouts: [],
          threadForClaudeSession: () => Effect.succeed(null),
          threadsForDir: () => Effect.succeed([]),
        }),
        decisionMappingChanges: Stream.fromQueue(mappingEvents),
        checkouts: Effect.succeed([]),
      }),
    ),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      watch: (dir, options) =>
        fs
          .watch(dir, {
            ...options,
            onReady: () => {
              watched.push(dir);
              options?.onReady?.();
            },
          })
          .pipe(Stream.tap((event) => Queue.offer(events, path.resolve(dir, event.path)))),
    }),
  );

  const reply = Effect.fn("RunsSourceTest.reply")(function* (value: unknown, exitCode = 0) {
    const file = path.join(temp, String(++replyNumber));
    yield* fs.writeFileString(`${file}.out`, JSON.stringify(value));
    if (exitCode !== 0) yield* fs.writeFileString(`${file}.code`, String(exitCode));
  });

  const seedPair = Effect.fn("RunsSourceTest.seedPair")(function* (
    record: ReturnType<typeof pair>,
  ) {
    yield* fs.makeDirectory(pairDir(record.initiative), { recursive: true });
    yield* fs.writeFileString(
      path.join(pairDir(record.initiative), "record.json"),
      JSON.stringify(record),
    );
  });

  const rewriteRecord = Effect.fn("RunsSourceTest.rewriteRecord")(function* (
    record: ReturnType<typeof pair>,
  ) {
    const tempRecord = path.join(pairDir(record.initiative), "record.tmp");
    const finalRecord = path.join(pairDir(record.initiative), "record.json");
    yield* fs.writeFileString(tempRecord, JSON.stringify(record));
    yield* fs.rename(tempRecord, finalRecord);
  });

  const fileEvent = (file: string) =>
    Stream.fromQueue(events).pipe(
      Stream.filter((name) => name === file),
      Stream.runHead,
    );

  return {
    source,
    fs,
    path,
    initiativesRoot,
    pairsDir,
    pairDir,
    liveDir,
    seedPair,
    rewriteRecord,
    reply,
    fileEvent,
    calls: fs.readFileString(path.join(temp, "calls.log")).pipe(
      Effect.map((value) => value.trimEnd().split("\n")),
      Effect.orElseSucceed(() => []),
    ),
    nudges,
    lookups,
    threads,
    watched,
    changeMapping: Queue.offer(mappingEvents, undefined),
    setReadiness: (value: PluginDispatchReadiness) =>
      Ref.set(readiness, value).pipe(Effect.andThen(Queue.offer(readinessEvents, undefined))),
    setMessages: (value: ReadonlyArray<PluginRunMessage>) =>
      Ref.set(messages, value).pipe(Effect.andThen(Queue.offer(queueEvents, undefined))),
  };
});

const observe = Effect.fn("RunsSourceTest.observe")(function* (source: RunsSource) {
  const published = yield* Queue.unbounded<Effect.Success<RunsSource["snapshot"]>>();
  yield* source.changes.pipe(
    Stream.runForEach(() =>
      source.snapshot.pipe(Effect.flatMap((value) => Queue.offer(published, value))),
    ),
    Effect.forkScoped,
  );
  return published;
});

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);

it.layer(services)("runs source", (it) => {
  it.effect("builds slug-ordered runs and initial digests from the dp fixture", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const source = yield* fixture.source;
      const [snapshot, concurrent] = yield* Effect.all([source.snapshot, source.snapshot], {
        concurrency: 2,
      });
      expect(concurrent).toEqual(snapshot);
      expect(
        snapshot.runs.map(({ slug, state, needsPersonCount, flagsAt, spend }) => ({
          slug,
          state,
          needsPersonCount,
          flagsAt,
          spend,
        })),
      ).toEqual([
        {
          slug: "alpha-refactor",
          state: "running",
          needsPersonCount: 1,
          flagsAt: NOW,
          spend: { usd: null, ceilingUsd: 920, state: "unknown", asOf: null },
        },
        {
          slug: "beta-cleanup",
          state: "running",
          needsPersonCount: 1,
          flagsAt: NOW,
          spend: { usd: null, ceilingUsd: 800, state: "unknown", asOf: null },
        },
      ]);
      expect(yield* fixture.calls).toEqual([
        STATUS,
        digest("alpha-refactor"),
        digest("beta-cleanup"),
      ]);
    }),
  );

  it.effect(
    "debounces atomic rewrites into one all-pair status read, nudging only changed records",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const alpha = pair("alpha", { updated_at: "2026-11-28T20:59:00.000Z" });
        const beta = pair("beta");
        yield* fixture.seedPair(alpha);
        yield* fixture.seedPair(beta);
        yield* fixture.reply(statusReply(beta, alpha));
        yield* fixture.reply(digestReply());
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect((yield* source.snapshot).runs.map((run) => run.slug)).toEqual(["alpha", "beta"]);
        fixture.nudges.length = 0;
        yield* TestClock.adjust("60 seconds");

        const updated = pair("alpha", { state: "degraded", updated_at: UPDATED });
        yield* fixture.reply(statusReply(beta, updated));
        yield* fixture.reply(digestReply("needs-person-2"));
        const record = fixture.path.join(fixture.pairDir("alpha"), "record.json");
        yield* fixture.rewriteRecord({ ...updated, state: "maintenance" });
        yield* fixture.fileEvent(record);
        yield* TestClock.adjust("200 millis");
        yield* fixture.rewriteRecord(updated);
        yield* fixture.fileEvent(record);
        yield* TestClock.adjust("249 millis");
        expect(yield* Queue.size(published)).toBe(0);
        expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), digest("beta")]);
        yield* TestClock.adjust("1 millis");

        const { runs } = yield* Queue.take(published);
        expect(
          runs.map(({ slug, updatedAt, state, needsPersonCount }) => ({
            slug,
            updatedAt,
            state,
            needsPersonCount,
          })),
        ).toEqual([
          { slug: "alpha", updatedAt: UPDATED, state: "degraded", needsPersonCount: 2 },
          { slug: "beta", updatedAt: NOW, state: "running", needsPersonCount: 0 },
        ]);
        expect(fixture.nudges).toEqual(["alpha"]);
        yield* TestClock.adjust("10 minutes");
        expect(yield* Queue.size(published)).toBe(0);
        expect(yield* fixture.calls).toEqual([
          STATUS,
          digest("alpha"),
          digest("beta"),
          STATUS,
          digest("alpha"),
        ]);
      }),
  );

  it.effect(
    "nudges a changed record with the same timestamp and retains no run after a successful empty read",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const alpha = pair("alpha");
        const old = pair("old", { state: "closed", closed_at: "2026-11-27T20:00:00.000Z" });
        yield* fixture.seedPair(alpha);
        yield* fixture.reply(statusReply(alpha, old));
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const published = yield* observe(source);
        yield* source.snapshot;
        fixture.nudges.length = 0;

        const updated = pair("alpha", { admission: "closed" });
        yield* fixture.reply(statusReply(updated, old));
        yield* fixture.rewriteRecord(updated);
        yield* fixture.fileEvent(fixture.path.join(fixture.pairDir("alpha"), "record.json"));
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(published)).runs.map((run) => [run.slug, run.admission])).toEqual(
          [["alpha", "closed"]],
        );
        expect(fixture.nudges).toEqual(["alpha"]);

        yield* fixture.reply(statusReply());
        yield* fixture.fs.remove(fixture.pairDir("alpha"), { recursive: true });
        yield* fixture.fileEvent(fixture.pairDir("alpha"));
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(published)).runs).toEqual([]);
        expect(yield* source.hasRun("alpha")).toEqual({ exists: false, closed: false });
        expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), STATUS, STATUS]);
      }),
  );

  it.effect(
    "coalesces updates inside each slug's minute, runs at the deadline and stops when quiet",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        yield* fixture.seedPair(pair("alpha"));
        yield* fixture.reply(statusReply(pair("alpha")));
        yield* fixture.reply(digestReply("needs-person-1"));
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect((yield* source.snapshot).runs[0]?.needsPersonCount).toBe(1);
        const record = fixture.path.join(fixture.pairDir("alpha"), "record.json");
        const update = (updated_at: string) =>
          Effect.gen(function* () {
            const updated = pair("alpha", { updated_at });
            yield* fixture.reply(statusReply(updated));
            yield* fixture.rewriteRecord(updated);
            yield* fixture.fileEvent(record);
            yield* TestClock.adjust("250 millis");
            const { runs } = yield* Queue.take(published);
            expect(runs[0]?.updatedAt).toBe(updated_at);
            expect(runs[0]?.needsPersonCount).toBe(1);
          });

        yield* update("2026-11-28T21:00:00.100Z");
        yield* TestClock.adjust("30 seconds");
        yield* update("2026-11-28T21:00:30.250Z");
        yield* fixture.reply(digestReply("needs-person-3"));
        yield* TestClock.adjust("29499 millis");
        expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), STATUS, STATUS]);
        yield* TestClock.adjust("1 millis");

        const { runs } = yield* Queue.take(published);
        expect(runs[0]?.flags).toEqual([{ kind: "needs-person", raw: "needs-person-3" }]);
        expect(runs[0]?.flagsAt).toBe(UPDATED);
        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.size(published)).toBe(0);
        expect(yield* fixture.calls).toEqual([
          STATUS,
          digest("alpha"),
          STATUS,
          STATUS,
          digest("alpha"),
        ]);
      }),
  );

  it.effect(
    "preserves flags on digest failure and counts that attempt against the next minute",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const alpha = pair("alpha");
        yield* fixture.seedPair(alpha);
        yield* fixture.reply(statusReply(alpha));
        yield* fixture.reply(digestReply("run-done"));
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect((yield* source.snapshot).runs[0]?.done).toBe(true);
        yield* TestClock.adjust("60 seconds");
        const record = fixture.path.join(fixture.pairDir("alpha"), "record.json");
        const update = Effect.fn("RunsSourceTest.updateAfterFailure")(function* (
          updated_at: string,
        ) {
          yield* fixture.rewriteRecord(pair("alpha", { updated_at }));
          yield* fixture.fileEvent(record);
          yield* TestClock.adjust("250 millis");
          const { runs } = yield* Queue.take(published);
          expect(runs[0]?.updatedAt).toBe(updated_at);
          expect(runs[0]?.flagsAt).toBe(NOW);
          expect(runs[0]?.done).toBe(true);
        });
        yield* fixture.reply(statusReply(pair("alpha", { updated_at: UPDATED })));
        yield* fixture.reply({}, 1);
        yield* update(UPDATED);

        const later = "2026-11-28T21:01:00.300Z";
        yield* fixture.reply(statusReply(pair("alpha", { updated_at: later })));
        yield* update(later);
        yield* fixture.reply(digestReply());
        yield* TestClock.adjust("59749 millis");
        expect(yield* fixture.calls).toEqual([
          STATUS,
          digest("alpha"),
          STATUS,
          digest("alpha"),
          STATUS,
        ]);
        yield* TestClock.adjust("1 millis");
        const { runs } = yield* Queue.take(published);
        expect(runs[0]?.flagsAt).toBe("2026-11-28T21:02:00.250Z");
        expect(runs[0]?.done).toBe(false);
        expect(yield* fixture.calls).toEqual([
          STATUS,
          digest("alpha"),
          STATUS,
          digest("alpha"),
          STATUS,
          digest("alpha"),
        ]);
      }),
  );

  it.effect("times digest retries per slug and cancels a trailing digest when a pair closes", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.seedPair(pair("alpha"));
      yield* fixture.reply(statusReply(pair("alpha")));
      yield* fixture.reply(digestReply("needs-person-1"));
      const source = yield* fixture.source;
      const published = yield* observe(source);
      yield* source.snapshot;

      const refresh = Effect.fn("RunsSourceTest.refreshPair")(function* (
        record: ReturnType<typeof pair>,
        ...pairs: ReadonlyArray<ReturnType<typeof pair>>
      ) {
        yield* fixture.reply(statusReply(record, ...pairs));
        yield* fixture.rewriteRecord(record);
        yield* fixture.fileEvent(
          fixture.path.join(fixture.pairDir(record.initiative), "record.json"),
        );
        yield* TestClock.adjust("250 millis");
        return yield* Queue.take(published);
      });
      const closing = pair("alpha", { state: "closing", updated_at: UPDATED });
      yield* refresh(closing);
      yield* fixture.reply(statusReply(closing, pair("beta")));
      yield* fixture.reply(digestReply("run-done"));
      yield* fixture.seedPair(pair("beta"));
      yield* fixture.fileEvent(fixture.pairDir("beta"));
      yield* TestClock.adjust("250 millis");
      expect((yield* Queue.take(published)).runs.map((run) => [run.slug, run.done])).toEqual([
        ["alpha", false],
        ["beta", true],
      ]);
      const closed = pair("alpha", { state: "closed", closed_at: NOW, updated_at: UPDATED });
      expect((yield* refresh(closed, pair("beta"))).runs[0]?.state).toBe("closed");
      expect(yield* source.hasRun("alpha")).toEqual({ exists: true, closed: true });
      yield* TestClock.adjust("2 minutes");
      expect(yield* fixture.calls).toEqual([
        STATUS,
        digest("alpha"),
        STATUS,
        STATUS,
        digest("beta"),
        STATUS,
      ]);
    }),
  );

  it.effect(
    "picks up a new pair when the initiatives root and its pair directory were missing",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        yield* fixture.reply(statusReply());
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect((yield* source.snapshot).runs).toEqual([]);
        yield* fixture.reply(statusReply(pair("alpha")));
        yield* fixture.reply(digestReply());
        yield* fixture.seedPair(pair("alpha"));
        yield* fixture.fileEvent(fixture.path.dirname(fixture.initiativesRoot));
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(published)).runs.map((run) => run.slug)).toEqual(["alpha"]);
        expect(yield* source.hasRun("alpha")).toEqual({ exists: true, closed: false });
        expect(yield* fixture.calls).toEqual([STATUS, STATUS, digest("alpha")]);
      }),
  );

  it.effect(
    "keeps valid pair status when the next status read fails, then recovers on a file event",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        yield* fixture.seedPair(pair("alpha"));
        yield* fixture.reply(statusReply(pair("alpha")));
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect((yield* source.snapshot).runs[0]?.updatedAt).toBe(NOW);
        const updated = pair("alpha", { updated_at: UPDATED });
        yield* fixture.reply({}, 1);
        yield* fixture.rewriteRecord(updated);
        const record = fixture.path.join(fixture.pairDir("alpha"), "record.json");
        yield* fixture.fileEvent(record);
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(published)).runs[0]?.updatedAt).toBe(NOW);
        yield* fixture.reply(statusReply(updated));
        yield* fixture.rewriteRecord(updated);
        yield* fixture.fileEvent(record);
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(published)).runs[0]?.updatedAt).toBe(UPDATED);
        expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), STATUS, STATUS]);
      }),
  );

  it.effect("follows record rewrites after a pair directory is replaced at the same path", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const alpha = pair("alpha");
      yield* fixture.seedPair(alpha);
      yield* fixture.reply(statusReply(alpha));
      yield* fixture.reply(digestReply());
      const source = yield* fixture.source;
      const published = yield* observe(source);
      expect((yield* source.snapshot).runs[0]?.state).toBe("running");

      const dir = fixture.pairDir("alpha");
      const replacement = pair("alpha", { state: "maintenance", updated_at: UPDATED });
      yield* fixture.reply(statusReply(replacement));
      yield* fixture.fs.rename(dir, fixture.path.join(fixture.initiativesRoot, "old-alpha"));
      yield* fixture.seedPair(replacement);
      yield* fixture.fileEvent(dir);
      yield* TestClock.adjust("250 millis");
      expect((yield* Queue.take(published)).runs[0]?.state).toBe("maintenance");
      expect(fixture.watched.filter((path) => path === dir)).toEqual([dir, dir]);

      const updated = { ...replacement, state: "degraded" };
      yield* fixture.reply(statusReply(updated));
      yield* fixture.rewriteRecord(updated);
      yield* fixture.fileEvent(fixture.path.join(dir, "record.json"));
      yield* TestClock.adjust("250 millis");
      expect((yield* Queue.take(published)).runs[0]?.state).toBe("degraded");
      expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), STATUS, STATUS]);
    }),
  );

  it.effect.each(["status", "digest"] as const)(
    "disables runs and steering when a %s reply has an incompatible envelope",
    (verb) =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        if (verb === "status") {
          yield* fixture.reply({ ...statusReply(pair("alpha")), v: 2 });
        } else {
          yield* fixture.reply(statusReply(pair("alpha")));
          yield* fixture.reply({ ...digestReply("run-done"), type: "wrong" });
        }
        const source = yield* fixture.source;
        const { runs, dispatch } = yield* source.snapshot;
        expect(runs).toEqual([]);
        expect(dispatch.dp.status).toBe("incompatible");
        expect(dispatch.dp.detail).toBe(
          verb === "status"
            ? "dp printed pair-status v2; expected pair-status v1."
            : "dp printed wrong v1; expected pair-digest v1.",
        );
        expect(dispatch.steering).toEqual({ available: false, reason: "dp-incompatible" });
        expect(yield* fixture.calls).toEqual(
          verb === "status" ? [STATUS] : [STATUS, digest("alpha")],
        );
      }),
  );

  it.effect(
    "publishes the last valid check-in, reads only the tail, and handles a missing file",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const alpha = pair("alpha");
        yield* fixture.seedPair(alpha);
        const log = fixture.path.join(fixture.pairDir("alpha"), "checkins.md");
        yield* fixture.fs.writeFileString(log, "");
        yield* fixture.reply(statusReply(alpha));
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect((yield* source.snapshot).runs[0]?.lastCheckIn).toBeNull();
        const append = Effect.fn("RunsSourceTest.appendCheckIn")(function* (text: string) {
          yield* fixture.reply(statusReply(alpha));
          yield* fixture.fs.writeFileString(log, text, { flag: "a" });
          yield* fixture.fileEvent(log);
          yield* TestClock.adjust("250 millis");
          return (yield* Queue.take(published)).runs[0]?.lastCheckIn;
        });

        expect(
          yield* append(
            "- 2026-11-28T20:57:00Z First\n- 2026-11-28T20:58:00Z Second\n- invalid Garbage\n",
          ),
        ).toEqual({
          at: "2026-11-28T20:58:00.000Z",
          text: "Second",
        });
        expect(yield* append(`${"x".repeat(4096)}\n`)).toBeNull();
        const latest = "- 2026-11-28T21:00:00Z Latest\n";
        expect(yield* append(`${latest}${"x".repeat(4096 - latest.length - 1)}\n`)).toEqual({
          at: NOW,
          text: "Latest",
        });
        expect(yield* append("\n")).toBeNull();
        const embedded = "- 2026-11-28T21:00:00Z Embedded in a non-check-in line\n";
        expect(yield* append(`prefix ${embedded}${"x".repeat(4096 - embedded.length)}`)).toBeNull();
        expect(yield* fixture.calls).toEqual([
          STATUS,
          digest("alpha"),
          STATUS,
          STATUS,
          STATUS,
          STATUS,
          STATUS,
        ]);
      }),
  );

  it.effect.each(["missing", "incompatible", "failed"] as const)(
    "publishes %s readiness and makes no dp calls even after a record rewrite",
    (status) =>
      Effect.gen(function* () {
        const readiness = ready(status);
        const fixture = yield* setup(readiness);
        yield* fixture.seedPair(pair("alpha"));
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect(yield* source.snapshot).toEqual({ runs: [], dispatch: readiness });
        yield* fixture.rewriteRecord(pair("alpha", { updated_at: UPDATED }));
        yield* fixture.fileEvent(fixture.path.join(fixture.pairDir("alpha"), "record.json"));
        yield* TestClock.adjust("250 millis");
        expect(yield* Queue.take(published)).toEqual({ runs: [], dispatch: readiness });
        expect(yield* fixture.calls).toEqual([]);
        expect(yield* source.hasRun("alpha")).toEqual({ exists: false, closed: false });
      }),
  );

  it.effect(
    "rechecks after readiness recovers, publishes queue changes, and gates dp again on failure",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup(ready("missing"));
        yield* fixture.seedPair(pair("alpha"));
        yield* fixture.reply(statusReply(pair("alpha")));
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const published = yield* observe(source);
        expect(yield* source.snapshot).toEqual({ runs: [], dispatch: ready("missing") });
        yield* fixture.setReadiness(ready("ok"));
        const recovered = yield* Queue.take(published);
        expect(recovered.dispatch).toEqual(ready("ok"));
        expect(recovered.runs.map((run) => [run.slug, run.messages])).toEqual([["alpha", []]]);
        yield* fixture.setMessages([pendingMessage]);
        expect((yield* Queue.take(published)).runs[0]?.messages).toEqual([pendingMessage]);

        const updated = pair("alpha", { updated_at: UPDATED });
        yield* fixture.reply(statusReply(updated));
        yield* fixture.rewriteRecord(updated);
        yield* fixture.fileEvent(fixture.path.join(fixture.pairDir("alpha"), "record.json"));
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(published)).runs[0]?.updatedAt).toBe(UPDATED);

        yield* fixture.setReadiness(ready("incompatible"));
        expect(yield* Queue.take(published)).toEqual({ runs: [], dispatch: ready("incompatible") });
        yield* TestClock.adjust("60 seconds");
        expect(yield* Queue.size(published)).toBe(0);
        expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), STATUS]);
      }),
  );

  it.effect("republishes live-registry spend with the shared cost state and freshness", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const alpha = pair("alpha", { spend_ceiling_usd: 20 });
      yield* fixture.fs.makeDirectory(fixture.liveDir, { recursive: true });
      yield* fixture.reply(statusReply(alpha));
      yield* fixture.reply(digestReply());
      const source = yield* fixture.source;
      const published = yield* observe(source);
      const [run] = (yield* source.snapshot).runs;
      expect(run?.spend).toEqual({ usd: null, ceilingUsd: 20, state: "unknown", asOf: null });
      expect(run?.lastCheckIn).toBeNull();

      yield* fixture.reply(statusReply(alpha));
      const file = fixture.path.join(fixture.liveDir, "alpha.json");
      const tempFile = fixture.path.join(fixture.liveDir, "alpha.tmp");
      yield* fixture.fs.writeFileString(
        tempFile,
        JSON.stringify({
          slug: "alpha",
          closed: false,
          totalWave: 1,
          totalRunning: 0,
          totalSettled: 0,
          totalCostUsd: 12,
          reportedCostUsd: 16,
          totalCostState: "final",
          started: NOW,
          touched: UPDATED,
          liveUntil: UPDATED,
        }),
      );
      yield* fixture.fs.rename(tempFile, file);
      yield* fixture.fileEvent(file);
      yield* TestClock.adjust("250 millis");
      expect((yield* Queue.take(published)).runs[0]?.spend).toEqual({
        usd: 16,
        ceilingUsd: 20,
        state: "exact",
        asOf: UPDATED,
      });
      expect(yield* fixture.calls).toEqual([STATUS, digest("alpha"), STATUS]);
    }),
  );

  it.effect(
    "includes the exact 24-hour closure cutoff and omits older or undated closed pairs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        yield* fixture.reply(
          statusReply(
            pair("old", { state: "closed", closed_at: "2026-11-27T20:00:00.000Z" }),
            pair("just-outside", { state: "closed", closed_at: "2026-11-27T20:59:59.999Z" }),
            pair("inside", { state: "closed", closed_at: "2026-11-27T21:00:00.001Z" }),
            pair("boundary", { state: "closed", closed_at: "2026-11-27T21:00:00.000Z" }),
            pair("unknown-date", { state: "closed", closed_at: "invalid" }),
            pair("undated", { state: "closed", closed_at: "" }),
          ),
        );
        const source = yield* fixture.source;
        expect((yield* source.snapshot).runs.map((run) => run.slug)).toEqual([
          "boundary",
          "inside",
        ]);
        expect(yield* source.hasRun("old")).toEqual({ exists: false, closed: false });
        expect(yield* fixture.calls).toEqual([STATUS]);
      }),
  );

  it.effect(
    "pages 202 unsorted incarnations newest first with an exclusive cursor and caches found threads",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const previous = Array.from({ length: 201 }, (_, index) => {
          const incarnation = ((index * 2) % 201) + 1;
          return { incarnation, session_id: `session-${incarnation}`, ended_at: UPDATED };
        });
        yield* fixture.reply(
          statusReply(
            pair("alpha", {
              roles: {
                driver: { session_id: "driver", incarnation: 4 },
                supervisor: { session_id: "supervisor", incarnation: 202, previous },
              },
            }),
          ),
        );
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const { runs } = yield* source.snapshot;
        expect(runs[0]?.roles.supervisor.threadIds).toEqual([SUPERVISOR_THREAD, PREVIOUS_THREAD]);
        const input = { slug: "alpha", role: "supervisor" } as const;
        const first = yield* source.sessions(input);
        expect(first.sessions).toHaveLength(50);
        expect(first.sessions[0]).toEqual({
          incarnation: 202,
          sessionId: "supervisor",
          threadId: SUPERVISOR_THREAD,
          endedAt: null,
        });
        expect(first.sessions.at(-1)).toEqual({
          incarnation: 153,
          sessionId: "session-153",
          threadId: null,
          endedAt: UPDATED,
        });
        expect(first.nextBeforeIncarnation).toBe(153);

        expect(yield* source.sessions({ ...input, limit: Number.NaN })).toEqual(first);
        for (const limit of [200, 201, Infinity]) {
          const capped = yield* source.sessions({ ...input, limit });
          expect(capped.sessions.map((session) => session.incarnation)).toEqual(
            Array.from({ length: 200 }, (_, index) => 202 - index),
          );
          expect(capped.nextBeforeIncarnation).toBe(3);
        }
        const last = yield* source.sessions({ ...input, beforeIncarnation: 3 });
        expect(last).toEqual({
          sessions: [
            { incarnation: 2, sessionId: "session-2", threadId: null, endedAt: UPDATED },
            { incarnation: 1, sessionId: "session-1", threadId: PREVIOUS_THREAD, endedAt: UPDATED },
          ],
          nextBeforeIncarnation: null,
        });
        expect(yield* source.sessions({ slug: "alpha", role: "driver", limit: 1 })).toEqual({
          sessions: [
            { incarnation: 4, sessionId: "driver", threadId: DRIVER_THREAD, endedAt: null },
          ],
          nextBeforeIncarnation: null,
        });
        for (const sessionId of ["driver", "supervisor", "session-1"]) {
          expect(fixture.lookups.filter((id) => id === sessionId)).toHaveLength(1);
        }
      }),
  );

  it.effect(
    "remembers an unmapped session until the thread mapping changes, then keeps the thread",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        yield* fixture.reply(
          statusReply(
            pair("alpha", {
              roles: {
                driver: { session_id: "late-driver", incarnation: 1 },
                supervisor: { session_id: "supervisor", incarnation: 1 },
              },
            }),
          ),
        );
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        const roleThreads = ({ runs }: Effect.Success<RunsSource["snapshot"]>) =>
          runs[0] && [runs[0].roles.driver.threadId, runs[0].roles.supervisor.threadId];
        const lateLookups = () => fixture.lookups.filter((id) => id === "late-driver").length;
        const published = yield* observe(source);
        expect(roleThreads(yield* source.snapshot)).toEqual([null, SUPERVISOR_THREAD]);
        fixture.threads.set("late-driver", LATE_THREAD);
        for (let round = 0; round < 3; round++) {
          expect(roleThreads(yield* source.snapshot)).toEqual([null, SUPERVISOR_THREAD]);
        }
        yield* source.sessions({ slug: "alpha", role: "driver" });
        expect(lateLookups()).toBe(1);

        yield* fixture.changeMapping;
        expect(roleThreads(yield* Queue.take(published))).toEqual([LATE_THREAD, SUPERVISOR_THREAD]);
        expect(lateLookups()).toBe(2);
        for (let round = 0; round < 3; round++) {
          expect(roleThreads(yield* source.snapshot)).toEqual([LATE_THREAD, SUPERVISOR_THREAD]);
        }
        expect(lateLookups()).toBe(2);
      }),
  );

  it.effect(
    "returns an empty page for an unbound role or exhausted cursor and fails for an unknown slug",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        yield* fixture.reply(
          statusReply(
            pair("alpha", {
              roles: { supervisor: { session_id: "supervisor", incarnation: 1 } },
            }),
          ),
        );
        yield* fixture.reply(digestReply());
        const source = yield* fixture.source;
        yield* source.snapshot;
        const empty = { sessions: [], nextBeforeIncarnation: null };
        expect(yield* source.sessions({ slug: "alpha", role: "driver" })).toEqual(empty);
        for (const beforeIncarnation of [1, 0, -1]) {
          expect(
            yield* source.sessions({ slug: "alpha", role: "supervisor", beforeIncarnation }),
          ).toEqual(empty);
        }
        const error = yield* Effect.flip(source.sessions({ slug: "unknown", role: "supervisor" }));
        expect(error.reason).toBe("run-not-found");
      }),
  );

  it.effect("clamps zero and negative page sizes and rounds fractional sizes down", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.reply(
        statusReply(
          pair("alpha", {
            roles: {
              supervisor: {
                session_id: "supervisor",
                incarnation: 2,
                previous: [{ incarnation: 1, session_id: "session-1" }],
              },
            },
          }),
        ),
      );
      yield* fixture.reply(digestReply());
      const source = yield* fixture.source;
      const input = { slug: "alpha", role: "supervisor" } as const;
      yield* source.snapshot;
      const first = {
        sessions: [
          { incarnation: 2, sessionId: "supervisor", threadId: SUPERVISOR_THREAD, endedAt: null },
        ],
        nextBeforeIncarnation: 2,
      };
      const pages = yield* Effect.forEach(
        [0, -1, -Infinity, 1.9],
        (limit) => source.sessions({ ...input, limit }),
        { concurrency: 3 },
      );
      expect(pages).toEqual([first, first, first, first]);
    }),
  );
});
