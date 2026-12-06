import * as NodeOS from "node:os";

import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, type RefereeStatus, WS_METHODS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as RefereeReader from "./RefereeReader.ts";

const fixture = {
  v: 1,
  type: "status",
  at: "2026-12-03T10:47:18.695366865-06:00",
  referee: {
    pid: 3574,
    version: "0.80.0",
    started_at: "2026-11-21T08:31:01.368380497-06:00",
    platform: "linux-cgroup",
    advisory: false,
    cpuset_delegated: true,
    reconciling: false,
    thermal: null,
  },
  mode: {
    v: 1,
    type: "mode",
    seq: 1,
    at: "2026-11-21T08:31:01.368940467-06:00",
    mode: "3",
    requested: "3",
    setting: "3",
    held: true,
    reason: "manual",
    applied: true,
    error: "",
    summary: "mode 3, manual, held",
    limits: {
      agents_memory_bytes: 60614602752,
      sessions_memory_high_bytes: 60614602752,
      jobs_memory_max_bytes: 60614602752,
      job_cpus: "2-15,18-31",
      threads: 28,
      admit_jobs: true,
    },
    cpuset_delegated: true,
    advisory: false,
  },
  budget: {
    agents_memory_bytes: 60614602752,
    sessions_memory_bytes: 42938368,
    jobs_memory_max_bytes: 60491239424,
    leased_bytes: 620265472,
    free_bytes: 58877657088,
    cpus: "2-15,18-31",
    threads: 28,
    pressure: { some_avg10: 0, full_avg10: 0 },
  },
  sessions: [
    {
      session_id: "11111111-1111-4111-8111-111111111111",
      kind: "interactive",
      pid: 1721395,
      cwd: "/home/dev/other-project",
      label: "other-project",
      registered_at: "2026-12-03T07:22:22Z",
      memory_current_bytes: 0,
      attribution: "spool",
      share: { threads: 28, memory_bytes: 60571664384, cpu_weight: 1000, boost_until: null },
      running: 1,
      queued: 0,
    },
    {
      session_id: "22222222-2222-4222-8222-222222222222",
      kind: "interactive",
      pid: 88199,
      cwd: "/home/dev/dev/rucode",
      label: "rucode",
      registered_at: "2026-12-03T16:29:33Z",
      memory_current_bytes: 0,
      attribution: "spool",
      share: { threads: 0, memory_bytes: 0, cpu_weight: 0, boost_until: null },
      running: 0,
      queued: 0,
    },
  ],
  jobs: [
    {
      id: "mx7rc8xbl16x",
      session_id: "11111111-1111-4111-8111-111111111111",
      kind: "gate",
      command: "sh -c bun run knip",
      fingerprint: "080905cdaddd5b5a",
      state: "running",
      unit: "dp-job-mx7rc8xbl16x.scope",
      pid: 4146787,
      pid_start: "104348776",
      placed: true,
      parent: "",
      started_at: "2026-12-03T10:22:08.458782312-06:00",
      attempt: 1,
      stoppable: true,
      gate_workers: 27,
      lease: {
        bytes: 620265472,
        estimate_bytes: 17515413504,
        memory_current_bytes: 539361280,
        memory_peak_bytes: 14182768640,
      },
      fence: { cpus: "2-15,18-31", threads: 28, cpu_weight: 1000, memory_high_bytes: 0 },
      reason: "",
    },
  ],
  queue: [],
  offloaded: [],
  you: { session_id: "22222222-2222-4222-8222-222222222222", attribution: "ancestors" },
};

const expected = {
  status: "present",
  mode: { name: "3", kind: "full", held: true, reason: "manual", admitJobs: true },
  memory: { budgetBytes: 60397977600, freeBytes: 58787364864 },
  runningCount: 1,
  runningGateCount: 1,
  running: [
    {
      id: "mx7rc8xbl16x",
      kind: "gate",
      sessionLabel: "other-project",
      cwd: "/home/dev/other-project",
      startedAt: "2026-12-03T10:22:08.458782312-06:00",
    },
  ],
  queuedCount: 0,
  queue: [],
} satisfies RefereeStatus;

const queued = {
  id: "pending-gate",
  kind: "gate",
  session_id: "22222222-2222-4222-8222-222222222222",
  position: 1,
  blocking: "mode",
  reason: "mode holds jobs",
  enqueued_at: "2026-12-03T16:30:00Z",
  waited_ms: 1000,
};

const queuedTrim = {
  id: "pending-gate",
  kind: "gate",
  sessionLabel: "rucode",
  cwd: "/home/dev/dev/rucode",
  position: 1,
  blocking: "mode",
  reason: "mode holds jobs",
  enqueuedAt: "2026-12-03T16:30:00Z",
};

const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const reply = (document: unknown = fixture) => Effect.succeed(output(JSON.stringify(document)));
const processInput = { command: "dp", argumentCount: 3 };
const spawnError = new ProcessRunner.ProcessSpawnError({ ...processInput, cause: "ENOENT" });
const timeoutError = new ProcessRunner.ProcessTimeoutError({ ...processInput, timeoutMs: 4_000 });
const readError = new ProcessRunner.ProcessReadError({
  ...processInput,
  stream: "stdout",
  cause: "EIO",
});

const setup = Effect.fnUntraced(function* (
  initial: ReturnType<ProcessRunner.ProcessRunner["Service"]["run"]> = reply(),
  {
    platform = "linux",
    ...options
  }: NonNullable<Parameters<typeof RefereeReader.make>[0]> & {
    readonly platform?: NodeJS.Platform;
  } = {},
) {
  const calls: ProcessRunner.ProcessRunInput[] = [];
  let next = initial;
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
    Effect.suspend(() => {
      calls.push(input);
      return next;
    });
  const { changes } = yield* RefereeReader.make(options).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, { run }),
    Effect.provideService(HostProcess.Platform, platform),
  );
  return {
    calls,
    changes,
    respondWith: (result: typeof next) =>
      Effect.sync(() => {
        next = result;
      }),
  };
});

const watch = Effect.fnUntraced(function* (changes: Stream.Stream<RefereeStatus>) {
  const seen = yield* Queue.unbounded<RefereeStatus>();
  const fiber = yield* Stream.runForEach(changes, (status) => Queue.offer(seen, status)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  return { next: Queue.take(seen), buffered: Queue.clear(seen), stop: Fiber.interrupt(fiber) };
});

it.effect("leaves dp idle before the first subscriber", () =>
  Effect.gen(function* () {
    const { calls } = yield* setup();
    yield* TestClock.adjust("20 seconds");
    expect(calls).toEqual([]);
  }),
);

it.effect("shares one read across simultaneous clients at each default interval", () =>
  Effect.gen(function* () {
    const { calls, changes, respondWith } = yield* setup();
    const [first, second] = yield* Effect.all([watch(changes), watch(changes)], { concurrency: 2 });
    expect(yield* first.next).toEqual(expected);
    expect(yield* second.next).toEqual(expected);
    expect(calls).toEqual([
      {
        command: "dp",
        args: ["referee", "status", "--json"],
        cwd: NodeOS.homedir(),
        timeout: "4 seconds",
        maxOutputBytes: 1_048_576,
      },
    ]);

    yield* respondWith(Effect.succeed(output("", 69)));
    yield* TestClock.adjust("4999 millis");
    expect(calls).toHaveLength(1);
    yield* TestClock.adjust("1 millis");
    const absent = { status: "absent", reason: "not-running" };
    expect(yield* first.next).toEqual(absent);
    expect(yield* second.next).toEqual(absent);
    expect(calls).toHaveLength(2);
    yield* TestClock.adjust("5 seconds");
    expect(calls).toHaveLength(3);
  }),
);

it.effect("replays the latest changed value immediately to a staggered subscriber", () =>
  Effect.gen(function* () {
    const { changes, calls, respondWith } = yield* setup(reply(), {
      platform: "linux",
      interval: "20 millis",
    });
    const first = yield* watch(changes);
    expect(yield* first.next).toEqual(expected);
    yield* respondWith(Effect.succeed(output("", 69)));
    yield* TestClock.adjust("20 millis");
    const absent = { status: "absent", reason: "not-running" };
    expect(yield* first.next).toEqual(absent);
    const late = yield* watch(changes);
    expect(yield* late.next).toEqual(absent);
    expect(calls).toHaveLength(2);
  }),
);

it.effect("keeps polling after one client leaves and shuts down after the last leaves", () =>
  Effect.gen(function* () {
    const { changes, calls, respondWith } = yield* setup();
    const first = yield* watch(changes);
    const second = yield* watch(changes);
    expect(yield* first.next).toEqual(expected);
    expect(yield* second.next).toEqual(expected);
    yield* first.stop;
    yield* respondWith(Effect.succeed(output("", 69)));
    yield* TestClock.adjust("5 seconds");
    expect(yield* second.next).toEqual({ status: "absent", reason: "not-running" });
    expect(calls).toHaveLength(2);
    yield* second.stop;
    yield* TestClock.adjust("20 seconds");
    expect(calls).toHaveLength(2);
    yield* respondWith(reply());
    const returning = yield* watch(changes);
    expect(yield* returning.next).toEqual(expected);
    expect(calls).toHaveLength(3);
  }),
);

it.effect("interrupts an in-flight read when the last client leaves", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const blocked = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
    );
    const { changes, calls } = yield* setup(blocked);
    const client = yield* watch(changes);
    yield* Deferred.await(started);
    yield* TestClock.adjust("15 seconds");
    expect(calls).toHaveLength(1);
    yield* client.stop;
    expect(yield* Deferred.isDone(stopped)).toBe(true);
    yield* TestClock.adjust("20 seconds");
    expect(calls).toHaveLength(1);
  }),
);

it.effect("emits the exact trimmed status for a successful dp read", () =>
  Effect.gen(function* () {
    const { changes } = yield* setup();
    expect(yield* Stream.runHead(changes)).toEqual(Option.some(expected));
  }),
);

it("joins the queued gate to its session and reports mode 2 with admission disabled", () => {
  const { held: _held, ...mode } = fixture.mode;
  expect(
    RefereeReader.trimRefereeStatus({
      ...fixture,
      mode: { ...mode, mode: "2", setting: "2", limits: { ...mode.limits, admit_jobs: false } },
      queue: [queued],
    }),
  ).toEqual({
    ...expected,
    mode: { name: "2", kind: "no-new-jobs", held: true, reason: "manual", admitJobs: false },
    queuedCount: 1,
    queue: [queuedTrim],
  });
});

it.each([
  ["an automatic setting without a held field", { setting: "auto", held: undefined }, false],
  ["explicit false despite a manual setting", { setting: "3", held: false }, false],
  ["explicit true despite an automatic setting", { setting: "auto", held: true }, true],
] as const)("uses the correct hold state for %s", (_case, fields, held) => {
  const { held: _held, ...mode } = fixture.mode;
  const { held: explicit, ...setting } = fields;
  expect(
    RefereeReader.trimRefereeStatus({
      ...fixture,
      mode: { ...mode, ...setting, ...(explicit === undefined ? {} : { held: explicit }) },
    }),
  ).toEqual({ ...expected, mode: { ...expected.mode, held } });
});

it.each([
  [[10, 3, 9, 1, 8, 4, 7, 2, 5, 6], 10, [1, 2, 3, 4, 5, 6, 7, 8]],
  [[9, 8, 7, 6, 5, 4, 3, 2, 1], 9, [1, 2, 3, 4, 5, 6, 7, 8]],
  [[8, 7, 6, 5, 4, 3, 2, 1], 8, [1, 2, 3, 4, 5, 6, 7, 8]],
] as const)("caps the queue in position order for input %j", (positions, queuedCount, shown) => {
  const queue = positions.map((position) => ({ ...queued, id: `job-${position}`, position }));
  expect(RefereeReader.trimRefereeStatus({ ...fixture, queue })).toEqual({
    ...expected,
    queuedCount,
    queue: shown.map((position) => ({ ...queuedTrim, id: `job-${position}`, position })),
  });
});

it.each([
  ["memory", "memory"],
  ["mode", "mode"],
  ["gate-turn", "gate-turn"],
  ["reconciling", "reconciling"],
  ["cpuset", "cpuset"],
  ["thermal", "thermal"],
  ["other", "other"],
  ["cpu", "other"],
  ["", "other"],
])("maps blocking %j to %j and allows an unlisted session", (blocking, normalized) => {
  expect(
    RefereeReader.trimRefereeStatus({
      ...fixture,
      queue: [{ ...queued, session_id: "unknown", blocking }],
    }),
  ).toEqual({
    ...expected,
    queuedCount: 1,
    queue: [{ ...queuedTrim, sessionLabel: "", cwd: "", blocking: normalized }],
  });
});

it("keeps the earliest eight running jobs and counts gates beyond the cap", () => {
  const jobs = [
    { state: "finished" },
    {
      id: "late-gate",
      kind: "gate",
      state: "running",
      started_at: "2026-12-03T16:22:08.000000002Z",
    },
    ...["07", "06", "05", "04", "03", "02", "01"].map((seconds) => ({
      id: `job-${seconds}`,
      kind: "build",
      state: "running",
      started_at: `2026-12-03T16:22:${seconds}Z`,
    })),
    {
      id: "early-gate",
      kind: "gate",
      state: "running",
      started_at: "2026-12-03T17:22:08.000000001+01:00",
    },
  ].map((job) => ({ ...job, session_id: fixture.sessions[0]!.session_id }));
  expect(RefereeReader.trimRefereeStatus({ ...fixture, jobs })).toEqual({
    ...expected,
    runningCount: 9,
    runningGateCount: 2,
    running: [
      ...["01", "02", "03", "04", "05", "06", "07"].map((seconds) => ({
        ...expected.running[0],
        id: `job-${seconds}`,
        kind: "build",
        startedAt: `2026-12-03T16:22:${seconds}Z`,
      })),
      {
        ...expected.running[0],
        id: "early-gate",
        startedAt: "2026-12-03T17:22:08.000000001+01:00",
      },
    ],
  });
});

it("defaults omitted collections to empty", () => {
  const { referee, mode, budget } = fixture;
  expect(RefereeReader.trimRefereeStatus({ referee, mode, budget })).toEqual({
    ...expected,
    runningCount: 0,
    runningGateCount: 0,
    running: [],
  });
});

it("fills empty session fields when sessions are omitted", () => {
  const { sessions: _sessions, ...document } = fixture;
  expect(RefereeReader.trimRefereeStatus({ ...document, queue: [queued] })).toEqual({
    ...expected,
    running: [{ ...expected.running[0], sessionLabel: "", cwd: "" }],
    queuedCount: 1,
    queue: [{ ...queuedTrim, sessionLabel: "", cwd: "" }],
  });
});

it.each([
  [0, 0],
  [1, 0],
  [268435455, 0],
  [268435456, 268435456],
  [268435457, 268435456],
  [536870912, 536870912],
])("floors %d bytes to %d for both memory fields", (bytes, floored) => {
  expect(
    RefereeReader.trimRefereeStatus({
      ...fixture,
      budget: { agents_memory_bytes: bytes, free_bytes: bytes },
    }),
  ).toEqual({ ...expected, memory: { budgetBytes: floored, freeBytes: floored } });
});

it.effect.each([
  ["referee advisory", { ...fixture, referee: { ...fixture.referee, advisory: true } }],
  ["mode advisory", { ...fixture, mode: { ...fixture.mode, advisory: true } }],
] as const)("emits unsupported-platform for %s", ([, document]) =>
  Effect.gen(function* () {
    const { changes } = yield* setup(reply(document));
    expect(yield* Stream.runHead(changes)).toEqual(
      Option.some({ status: "absent", reason: "unsupported-platform" }),
    );
  }),
);

it.effect.each([
  [
    "exit 69",
    Effect.succeed(output(JSON.stringify(fixture), 69)),
    { status: "absent", reason: "not-running" },
  ],
  ["a spawn failure", Effect.fail(spawnError), { status: "absent", reason: "dp-missing" }],
  ["a timeout", Effect.fail(timeoutError), { status: "unreadable" }],
  [
    "a timed-out result",
    Effect.succeed({ ...output(JSON.stringify(fixture)), timedOut: true }),
    { status: "unreadable" },
  ],
  ["a read error", Effect.fail(readError), { status: "unreadable" }],
  [
    "invalid UTF-8",
    Effect.succeed({ ...output(JSON.stringify(fixture)), stdoutInvalidUtf8: true }),
    { status: "unreadable" },
  ],
  ["exit 70", Effect.succeed(output(JSON.stringify(fixture), 70)), { status: "unreadable" }],
  ["exit 68", Effect.succeed(output(JSON.stringify(fixture), 68)), { status: "unreadable" }],
  ["empty stdout", Effect.succeed(output("")), { status: "unreadable" }],
  ["invalid JSON", Effect.succeed(output("{bad")), { status: "unreadable" }],
  ["a JSON null", reply(null), { status: "unreadable" }],
  [
    "missing mode",
    reply({ referee: fixture.referee, budget: fixture.budget }),
    { status: "unreadable" },
  ],
  [
    "wrong budget type",
    reply({ ...fixture, budget: { ...fixture.budget, free_bytes: "10" } }),
    { status: "unreadable" },
  ],
  [
    "negative free bytes",
    reply({ ...fixture, budget: { ...fixture.budget, free_bytes: -1 } }),
    { status: "unreadable" },
  ],
  ["malformed jobs", reply({ ...fixture, jobs: {} }), { status: "unreadable" }],
  [
    "a running job without a start time",
    reply({
      ...fixture,
      jobs: [{ id: "gate", kind: "gate", session_id: "session", state: "running" }],
    }),
    { status: "unreadable" },
  ],
  [
    "an invalid running start time",
    reply({ ...fixture, jobs: [{ ...fixture.jobs[0], started_at: "" }] }),
    { status: "unreadable" },
  ],
  [
    "queue position zero",
    reply({ ...fixture, queue: [{ ...queued, position: 0 }] }),
    { status: "unreadable" },
  ],
  [
    "negative queue position",
    reply({ ...fixture, queue: [{ ...queued, position: -1 }] }),
    { status: "unreadable" },
  ],
  [
    "noninteger queue position",
    reply({ ...fixture, queue: [{ ...queued, position: 1.5 }] }),
    { status: "unreadable" },
  ],
] as const)("emits a status for %s and recovers on a good read", ([, initial, status]) =>
  Effect.gen(function* () {
    const { changes, calls, respondWith } = yield* setup(initial, {
      platform: "linux",
      interval: "20 millis",
    });
    const client = yield* watch(changes);
    expect(yield* client.next).toEqual(status);
    yield* respondWith(reply());
    yield* TestClock.adjust("20 millis");
    expect(yield* client.next).toEqual(expected);
    expect(calls).toHaveLength(2);
  }),
);

it.effect.each([
  ["darwin", "mac"],
  ["win32", "unsupported-platform"],
] as const)("emits the platform reason once on %s without invoking dp", ([platform, reason]) =>
  Effect.gen(function* () {
    const { calls, changes } = yield* setup(Effect.fail(spawnError), { platform });
    expect(yield* Stream.runCollect(changes)).toEqual([{ status: "absent", reason }]);
    yield* TestClock.adjust("20 seconds");
    expect(calls).toEqual([]);
  }),
);

it.effect("emits unreadable once when an RPC runtime has no reader service", () =>
  Effect.gen(function* () {
    expect(yield* Stream.runCollect(RefereeReader.unavailable.changes)).toEqual([
      { status: "unreadable" },
    ]);
  }),
);

it.effect.each([
  ["identical dp reads", fixture],
  ["changes to omitted timestamps", { ...fixture, at: "2026-12-03T10:47:23-06:00" }],
  [
    "free memory staying in the same step",
    { ...fixture, budget: { ...fixture.budget, free_bytes: 59055800319 } },
  ],
] as const)("suppresses %s but emits across the next memory step", ([, second]) =>
  Effect.gen(function* () {
    const { calls, changes, respondWith } = yield* setup();
    const client = yield* watch(changes);
    expect(yield* client.next).toEqual(expected);
    yield* respondWith(reply(second));
    yield* TestClock.adjust("5 seconds");
    expect(calls).toHaveLength(2);
    yield* respondWith(
      reply({ ...fixture, budget: { ...fixture.budget, free_bytes: 59055800320 } }),
    );
    yield* TestClock.adjust("5 seconds");
    expect(yield* client.buffered).toEqual([
      {
        ...expected,
        memory: { budgetBytes: 60397977600, freeBytes: 59055800320 },
      },
    ]);
    expect(calls).toHaveLength(3);
  }),
);

it.effect("ignores increasing queue wait time but emits a changed blocking reason", () =>
  Effect.gen(function* () {
    const { changes, calls, respondWith } = yield* setup(reply({ ...fixture, queue: [queued] }));
    const client = yield* watch(changes);
    const pending = { ...expected, queuedCount: 1, queue: [queuedTrim] };
    expect(yield* client.next).toEqual(pending);
    yield* respondWith(reply({ ...fixture, queue: [{ ...queued, waited_ms: 6000 }] }));
    yield* TestClock.adjust("5 seconds");
    expect(calls).toHaveLength(2);
    expect(yield* client.buffered).toEqual([]);
    yield* respondWith(reply({ ...fixture, queue: [{ ...queued, blocking: "memory" }] }));
    yield* TestClock.adjust("5 seconds");
    expect(yield* client.next).toEqual({
      ...pending,
      queue: [{ ...queuedTrim, blocking: "memory" }],
    });
  }),
);

it.effect("warns once per status kind or absence reason transition", () => {
  const warnings: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return Effect.gen(function* () {
    const { calls, changes, respondWith } = yield* setup(Effect.fail(spawnError));
    const client = yield* watch(changes);
    expect(yield* client.next).toEqual({ status: "absent", reason: "dp-missing" });
    expect(warnings).toHaveLength(1);
    yield* TestClock.adjust("5 seconds");
    expect(calls).toHaveLength(2);
    expect(warnings).toHaveLength(1);

    yield* respondWith(Effect.succeed(output("", 69)));
    yield* TestClock.adjust("5 seconds");
    expect(yield* client.next).toEqual({ status: "absent", reason: "not-running" });
    expect(warnings).toHaveLength(2);

    yield* respondWith(Effect.fail(timeoutError));
    yield* TestClock.adjust("5 seconds");
    expect(yield* client.next).toEqual({ status: "unreadable" });
    expect(warnings).toHaveLength(3);

    yield* respondWith(reply());
    yield* TestClock.adjust("5 seconds");
    expect(yield* client.next).toEqual(expected);
    const recovered = warnings.length;

    yield* respondWith(reply({ ...fixture, budget: { ...fixture.budget, free_bytes: 0 } }));
    yield* TestClock.adjust("5 seconds");
    expect(yield* client.next).toEqual({
      ...expected,
      memory: { ...expected.memory, freeBytes: 0 },
    });
    expect(warnings).toHaveLength(recovered);
  }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
});

it("requires the orchestration read scope on referee.subscribe", () => {
  expect(WS_METHODS.refereeSubscribe).toBe("referee.subscribe");
  expect(requiredScopeForRpcMethod(WS_METHODS.refereeSubscribe)).toBe(AuthOrchestrationReadScope);
});
