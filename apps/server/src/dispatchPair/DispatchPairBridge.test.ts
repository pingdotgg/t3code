// @effect-diagnostics-next-line nodeBuiltinImport:off -- The spec derives message ids from a sha256.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type DispatchPairNote,
  type DispatchPairSnapshot,
  type DispatchPairSnapshotStatus,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DispatchPairActions from "./DispatchPairActions.ts";
import * as DispatchPairBridge from "./DispatchPairBridge.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";
import type { DpPairIntent, DpPairIntentsDocument, DpPairStateEntry } from "./dpPairCli.ts";
import { type ExecutorOutcome, type ExecutorPair, IntentExecutor } from "./IntentExecutor.ts";

type PendingPair = DpPairIntentsDocument["pairs"][number];
type Receipt = NonNullable<DpPairIntent["receipt"]>;

const ENV = "env-1";
const AT = "2026-12-03T10:00:00Z";

const receipt = (
  intent: string,
  stage: Receipt["stage"],
  fields: Partial<Receipt> = {},
): Receipt => ({
  v: 1,
  intent,
  environment_id: ENV,
  stage,
  thread_id: "",
  provider_session_id: "",
  message_id: "",
  delivery: "",
  reason: "",
  at: AT,
  ...fields,
});

const base = (id: string, seq: number, receiptValue?: Receipt) => ({
  v: 1 as const,
  type: "pair-intent" as const,
  id,
  initiative: "alpha",
  generation: 3,
  seq,
  at: AT,
  ...(receiptValue === undefined ? {} : { receipt: receiptValue }),
});

const launch = (
  id: string,
  role: "driver" | "supervisor",
  seq: number,
  receiptValue?: Receipt,
): DpPairIntent => ({
  ...base(id, seq, receiptValue),
  role,
  kind: "launch",
  payload: {
    parent_thread_id: "thread-planner",
    cwd: "/abs/checkout",
    title: `alpha ${role}`,
    provider: "claudeAgent",
    model: "sonnet",
    permission_mode: "bypassPermissions",
    prompt: "Start.",
    brief_path: "/abs/brief.md",
    incarnation: 0,
  },
});

const deliver = (
  id: string,
  role: "driver" | "supervisor",
  seq: number,
  payload: Extract<DpPairIntent, { kind: "deliver" }>["payload"] = { text: `note ${id}` },
  receiptValue?: Receipt,
): DpPairIntent => ({ ...base(id, seq, receiptValue), role, kind: "deliver", payload });

const wake = (id: string, seq: number): DpPairIntent => ({
  ...base(id, seq),
  role: "supervisor",
  kind: "wake",
  payload: { mode: "queue", reason: "flags", flags: [], text: `wake ${id}` },
});

const reset = (id: string, seq: number): DpPairIntent => ({
  ...base(id, seq),
  role: "supervisor",
  kind: "reset",
  payload: { fresh_context: true, reason: "context-limit", text: `reset ${id}` },
});

const pair = (
  intents: ReadonlyArray<DpPairIntent>,
  overrides: Partial<PendingPair> = {},
): PendingPair => ({
  initiative: "alpha",
  generation: 3,
  environment_id: ENV,
  parent_thread_id: "thread-planner",
  state: "running",
  stage: "",
  intents,
  ...overrides,
});

const entry = (
  initiative: string,
  overrides: Partial<DpPairStateEntry> = {},
): DpPairStateEntry => ({
  initiative,
  title: initiative,
  host: "rucode",
  environment_id: ENV,
  parent_thread_id: "thread-planner",
  dir: "/abs/checkout",
  generation: 3,
  state: "running",
  state_reason: "",
  lifecycle: "running",
  started_at: "",
  closed_at: "",
  start: {
    ceiling_usd: 200,
    driver_model: "sonnet",
    supervisor_model: "opus",
    permission_mode: "bypassPermissions",
    dir: "/abs/checkout",
    status: "",
    done: "",
    handoff: "",
  },
  progress: { wave: 1, waves_total: 2, parts_merged: 0, parts_total: 2, parts_running: 1 },
  spend: {
    total_usd: 1,
    ceiling_usd: 200,
    fraction: 0.005,
    near_ceiling: false,
    at_ceiling: false,
    cost_state: "final",
    waves_usd: 0,
    by_seat: { driver: 1, supervisor: 0 },
  },
  supervision: {
    paused: false,
    last_checkin_at: "",
    last_wake_at: "",
    next_digest_at: "",
    wake_pending: false,
  },
  restart: { seen_at: "", reconciled_at: "" },
  seats: [
    {
      role: "driver",
      thread_id: "thread-driver",
      model: "sonnet",
      status: "active",
      since: "",
      step: "",
      spend_usd: 1,
      session_ids: [],
    },
    {
      role: "supervisor",
      thread_id: "thread-supervisor",
      model: "opus",
      status: "active",
      since: "",
      step: "",
      spend_usd: 0,
      session_ids: [],
    },
  ],
  attention: [],
  decisions: [],
  pending_intents: 0,
  updated_at: AT,
  ...overrides,
});

/** Both seats launched and accepted by dp before this process started. */
const launchedHistory = [
  launch("l-driver", "driver", 1, receipt("l-driver", "accepted", { provider_session_id: "s-d" })),
  launch(
    "l-super",
    "supervisor",
    1,
    receipt("l-super", "accepted", { provider_session_id: "s-s" }),
  ),
];

const outcome = (
  stage: ExecutorOutcome["stage"],
  fields: Partial<ExecutorOutcome> = {},
): ExecutorOutcome => ({
  stage,
  threadId: "",
  messageId: "",
  providerSessionId: "",
  delivery: "",
  reason: "",
  ...fields,
});

const runOutput = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const pairError = (code: number, reason: string) =>
  runOutput(
    JSON.stringify({ v: 1, type: "pair-error", ok: false, code: "E", reason, msg: reason }),
    code,
  );

const expectedMessageId = (intentId: string) =>
  `message:dp-pair:dpi-${NodeCrypto.createHash("sha256")
    .update(`${ENV}\n${intentId}`)
    .digest("hex")
    .slice(0, 40)}`;

interface Script {
  status: DispatchPairSnapshotStatus;
  pending: ReadonlyArray<PendingPair>;
  history: ReadonlyArray<PendingPair>;
  entries: ReadonlyArray<DpPairStateEntry>;
  /** Exit codes for the next receipt writes; an empty list answers success. */
  receiptAnswers: Array<ProcessRunner.ProcessRunOutput>;
  execute: (
    intent: DpPairIntent,
    pair: ExecutorPair,
    store: DispatchPairStore.DispatchPairStore["Service"],
  ) => Effect.Effect<ExecutorOutcome>;
  observe: (intent: DpPairIntent, previous: ExecutorOutcome) => ExecutorOutcome;
  /** Answers for pair verbs other than intents and receipt, keyed "<verb> <slug>". */
  verbAnswers: Record<string, ProcessRunner.ProcessRunOutput>;
}

interface WrittenReceipt {
  readonly args: ReadonlyArray<string>;
  readonly receipt: Receipt;
  readonly atMillis: number;
}

const setup = Effect.fnUntraced(function* (initial: Partial<Script>) {
  const realFs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* realFs.makeTempDirectoryScoped({ prefix: "dispatch-pair-bridge-" });
  const root = path.join(home, "initiatives");
  yield* realFs.makeDirectory(path.join(root, ".pairs"), { recursive: true });
  const command = path.join(home, "dp");
  yield* realFs.writeFileString(command, "");
  yield* realFs.chmod(command, 0o755);

  const script: Script = {
    status: "ready",
    pending: [],
    history: [],
    entries: [],
    receiptAnswers: [],
    execute: (intent) =>
      Effect.succeed(
        outcome("accepted", {
          threadId: intent.kind === "launch" ? `thread-${intent.role}` : "",
          delivery: "started",
          providerSessionId: intent.kind === "launch" ? "s-new" : "",
        }),
      ),
    observe: () => outcome(null),
    verbAnswers: {},
    ...initial,
  };
  const events = yield* Queue.unbounded<string>();
  const log = (event: string) => Queue.offer(events, event).pipe(Effect.asVoid);
  const readTimes: Array<number> = [];
  const receipts: Array<WrittenReceipt> = [];
  const executed: Array<{ readonly environmentId: string; readonly pair: ExecutorPair }> = [];
  const runs: Array<ReadonlyArray<string>> = [];

  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
    Effect.gen(function* () {
      runs.push(input.args);
      const [, verb, slug] = input.args;
      if (verb === "intents") {
        yield* log("history");
        const pairs = input.args.includes("--pending") ? script.pending : script.history;
        return runOutput(JSON.stringify({ v: 1, type: "pair-intents", pairs }));
      }
      if (verb === "receipt") {
        const written = JSON.parse(input.stdin ?? "") as Receipt;
        receipts.push({
          args: input.args,
          receipt: written,
          atMillis: yield* Clock.currentTimeMillis,
        });
        yield* log(`receipt ${written.intent} ${written.stage}`);
        const answer = script.receiptAnswers.shift();
        return (
          answer ??
          runOutput(
            JSON.stringify({
              v: 1,
              type: "pair-receipt",
              ok: true,
              intent: written.intent,
              stage: written.stage,
              duplicate: false,
              state: "running",
            }),
          )
        );
      }
      yield* log(`${verb} ${slug}`);
      return (
        script.verbAnswers[`${verb} ${slug}`] ??
        runOutput(JSON.stringify({ v: 1, type: `pair-${verb}` }))
      );
    });

  const published = yield* SubscriptionRef.make<DispatchPairSnapshot | null>(null);
  const state = DispatchPairState.DispatchPairState.of({
    changes: SubscriptionRef.changes(published).pipe(
      Stream.filter((snapshot): snapshot is DispatchPairSnapshot => snapshot !== null),
    ),
    latest: Effect.succeed(null),
    read: Effect.gen(function* () {
      readTimes.push(yield* Clock.currentTimeMillis);
      yield* log("read");
      const snapshot: DispatchPairSnapshot = { status: script.status, detail: "", pairs: [] };
      yield* SubscriptionRef.set(published, snapshot);
      return {
        snapshot,
        pending: script.status === "ready" ? script.pending : [],
        entries: script.entries,
      };
    }),
  });

  const store = yield* DispatchPairStore.DispatchPairStore.pipe(
    Effect.provide(DispatchPairStore.layerMemory),
  );
  const executor = IntentExecutor.of({
    execute: (environmentId, executorPair, intent) =>
      Effect.gen(function* () {
        executed.push({ environmentId, pair: executorPair });
        yield* log(`execute ${intent.id}`);
        return yield* script.execute(intent, executorPair, store);
      }),
    observe: (_environmentId, _pair, intent, previous) =>
      log(`observe ${intent.id}`).pipe(Effect.as(script.observe(intent, previous))),
  });

  const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
  const fs = FileSystem.FileSystem.of({
    ...realFs,
    watch: (_dir, options) =>
      Stream.fromEffect(Effect.sync(() => options?.onReady?.())).pipe(
        Stream.drain,
        Stream.concat(Stream.fromQueue(watchEvents)),
      ),
  });

  const base = Layer.mergeAll(
    Layer.succeed(ProcessRunner.ProcessRunner, { run }),
    Layer.succeed(FileSystem.FileSystem, fs),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make(ENV)),
    }),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Layer.succeed(HostProcess.Environment, { PATH: home, DISPATCH_INITIATIVES_ROOT: root }),
  );
  const context = yield* Layer.build(
    DispatchPairBridge.layer.pipe(
      Layer.provideMerge(DispatchPairActions.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DispatchPairState.DispatchPairState, state),
          Layer.succeed(IntentExecutor, executor),
          Layer.succeed(DispatchPairStore.DispatchPairStore, store),
        ),
      ),
      Layer.provideMerge(base),
    ),
  );
  const bridge = Context.get(context, DispatchPairBridge.DispatchPairBridge);

  const next = (count: number) =>
    Queue.takeN(events, count).pipe(Effect.map((taken) => [...taken]));
  const signal = Queue.offer(watchEvents, {
    _tag: "Update",
    path: path.join(root, ".pairs", ".native-signal"),
  });
  return { script, bridge, store, next, signal, readTimes, receipts, executed, runs };
});

const restartReport = ["host-event alpha", "recover alpha"];

const sorted = (values: ReadonlyArray<string>) => values.toSorted();

it.effect("launches both seats and writes an accepted receipt for each as operator rucode", () =>
  Effect.gen(function* () {
    const intents = [launch("l-driver", "driver", 1), launch("l-super", "supervisor", 1)];
    const { next, receipts } = yield* setup({
      pending: [pair(intents)],
      history: [pair(intents)],
    });

    expect(yield* next(2)).toEqual(["read", "history"]);
    expect(sorted(yield* next(4))).toEqual([
      "execute l-driver",
      "execute l-super",
      "receipt l-driver accepted",
      "receipt l-super accepted",
    ]);
    const byIntent = Object.fromEntries(
      receipts.map((written) => [written.receipt.intent, written]),
    );
    expect(byIntent["l-driver"]?.receipt).toEqual({
      v: 1,
      intent: "l-driver",
      environment_id: ENV,
      stage: "accepted",
      thread_id: "thread-driver",
      provider_session_id: "s-new",
      message_id: "",
      delivery: "started",
      reason: "",
      at: "1970-01-01T00:00:00.000Z",
    });
    expect(byIntent["l-super"]?.receipt.thread_id).toBe("thread-supervisor");
    for (const written of receipts) {
      expect(written.args.slice(0, 3)).toEqual(["pair", "receipt", "alpha"]);
      expect(written.args).toContain("--operator=rucode");
      expect(written.args).toContain("--confirm=pair receipt alpha");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps a fenced launch pending and writes one receipt after release", () =>
  Effect.gen(function* () {
    const intent = launch("l-fenced", "driver", 1);
    const pending = [pair([intent])];
    const refusals = yield* Queue.unbounded<string>();
    const starts: Array<string> = [];
    let fenceClosed = true;
    const { bridge, next, receipts, executed } = yield* setup({
      pending,
      history: pending,
      execute: (row) =>
        Effect.gen(function* () {
          if (fenceClosed) {
            yield* Queue.offer(refusals, row.id);
            return outcome(null);
          }
          starts.push(row.id);
          return outcome("accepted", {
            threadId: "thread-fenced-driver",
            messageId: "message-fenced-driver",
            providerSessionId: "session-fenced-driver",
            delivery: "started",
          });
        }),
    });

    expect(yield* next(3)).toEqual(["read", "history", "execute l-fenced"]);
    expect(yield* Queue.take(refusals)).toBe("l-fenced");
    yield* bridge.kick;
    expect(yield* next(2)).toEqual(["read", "execute l-fenced"]);
    expect(yield* Queue.take(refusals)).toBe("l-fenced");
    expect(starts).toEqual([]);
    expect(receipts).toEqual([]);

    fenceClosed = false;
    yield* bridge.kick;
    expect(yield* next(3)).toEqual(["read", "execute l-fenced", "receipt l-fenced accepted"]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    expect(starts).toEqual(["l-fenced"]);
    expect(executed).toHaveLength(3);
    expect(receipts.map((written) => written.receipt)).toEqual([
      receipt("l-fenced", "accepted", {
        thread_id: "thread-fenced-driver",
        message_id: "message-fenced-driver",
        provider_session_id: "session-fenced-driver",
        delivery: "started",
        at: "1970-01-01T00:00:00.000Z",
      }),
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "holds a role's deliveries until its launch is accepted, then runs them in seq order one at a time",
  () =>
    Effect.gen(function* () {
      const intents = [
        deliver("d3", "driver", 3),
        launch("l-driver", "driver", 1),
        deliver("d2", "driver", 2),
      ];
      let launchReady = false;
      const { script, bridge, next, executed } = yield* setup({
        pending: [pair(intents)],
        history: [pair(intents)],
        entries: [entry("alpha", { seats: [] })],
        execute: (intent) =>
          Effect.succeed(
            intent.kind === "launch"
              ? launchReady
                ? outcome("accepted", { threadId: "thread-new-driver", providerSessionId: "s1" })
                : outcome(null)
              : intent.id === "d2"
                ? outcome("queued", { threadId: "thread-new-driver", delivery: "queued" })
                : outcome("accepted", { threadId: "thread-new-driver", delivery: "started" }),
          ),
        observe: (intent, previous) =>
          intent.id === "d2" ? { ...previous, stage: "accepted" } : outcome(null),
      });

      expect(yield* next(3)).toEqual(["read", "history", "execute l-driver"]);
      expect(yield* next(2)).toEqual(restartReport);

      launchReady = true;
      yield* bridge.kick;
      expect(yield* next(5)).toEqual([
        "read",
        "execute l-driver",
        "receipt l-driver accepted",
        "execute d2",
        "receipt d2 queued",
      ]);
      expect(executed.at(-1)?.pair.seats.driver.threadId).toBe("thread-new-driver");

      script.pending = [pair(intents.filter((intent) => intent.kind !== "launch"))];
      yield* bridge.kick;
      expect(yield* next(5)).toEqual([
        "read",
        "observe d2",
        "receipt d2 accepted",
        "execute d3",
        "receipt d3 accepted",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("runs a driver delivery and a supervisor wake in the same pass", () =>
  Effect.gen(function* () {
    const pending = [deliver("d1", "driver", 2), wake("w1", 2)];
    const { next, readTimes } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      execute: () => Effect.succeed(outcome("queued", { delivery: "queued" })),
    });

    expect(yield* next(2)).toEqual(["read", "history"]);
    expect(sorted(yield* next(4))).toEqual([
      "execute d1",
      "execute w1",
      "receipt d1 queued",
      "receipt w1 queued",
    ]);
    expect(readTimes).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("executes nothing for a pair that belongs to another environment", () =>
  Effect.gen(function* () {
    const elsewhere = pair([launch("l-other", "driver", 1), deliver("d-other", "driver", 2)], {
      environment_id: "env-2",
    });
    const { bridge, next } = yield* setup({ pending: [elsewhere], history: [elsewhere] });

    expect(yield* next(2)).toEqual(["read", "history"]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("writes a second accepted receipt when a queued delivery's run starts", () =>
  Effect.gen(function* () {
    const pending = [deliver("d1", "driver", 2)];
    const { bridge, next, receipts } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      execute: () =>
        Effect.succeed(
          outcome("queued", { threadId: "thread-driver", messageId: "m-1", delivery: "queued" }),
        ),
      observe: (_intent, previous) => ({ ...previous, stage: "accepted" }),
    });

    expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 queued"]);
    expect(yield* next(2)).toEqual(restartReport);
    yield* bridge.kick;
    expect(yield* next(3)).toEqual(["read", "observe d1", "receipt d1 accepted"]);
    expect(receipts.map((written) => [written.receipt.intent, written.receipt.stage])).toEqual([
      ["d1", "queued"],
      ["d1", "accepted"],
    ]);
    expect(receipts[1]?.receipt.message_id).toBe("m-1");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "after a restart, runs a role's pending intents again without relaunching an accepted seat",
  () =>
    Effect.gen(function* () {
      // A delivery the previous process sent and dp recorded as queued; this process never saw it.
      const pending = [
        deliver(
          "d2",
          "driver",
          2,
          { text: "again" },
          receipt("d2", "queued", { delivery: "queued" }),
        ),
      ];
      const { next, executed } = yield* setup({
        pending: [pair(pending)],
        history: [pair([...launchedHistory, ...pending])],
        entries: [entry("alpha")],
      });

      expect(yield* next(4)).toEqual(["read", "history", "execute d2", "receipt d2 accepted"]);
      expect(executed.map((call) => call.environmentId)).toEqual([ENV]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("fills a launch's missing session id from a later pass", () =>
  Effect.gen(function* () {
    const history = [
      launch(
        "l-driver",
        "driver",
        1,
        receipt("l-driver", "accepted", {
          thread_id: "thread-driver",
          message_id: "m-launch",
          delivery: "started",
        }),
      ),
    ];
    let session = "";
    const { bridge, next, receipts } = yield* setup({
      history: [pair(history)],
      entries: [entry("alpha")],
      observe: (_intent, previous) =>
        session === "" ? outcome(null) : { ...previous, providerSessionId: session },
    });

    expect(yield* next(3)).toEqual(["read", "history", "observe l-driver"]);
    expect(yield* next(2)).toEqual(restartReport);
    expect(yield* bridge.inFlight).toBe(1);

    session = "s-first";
    yield* TestClock.adjust(Duration.seconds(5));
    expect(yield* next(3)).toEqual(["read", "observe l-driver", "receipt l-driver accepted"]);
    expect(receipts[0]?.receipt).toMatchObject({
      intent: "l-driver",
      stage: "accepted",
      thread_id: "thread-driver",
      provider_session_id: "s-first",
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("marks a delivery's note void when dp voided its intent", () =>
  Effect.gen(function* () {
    const voided = deliver("d1", "driver", 2, { text: "late" }, receipt("d1", "void"));
    const { bridge, next, store } = yield* setup({
      history: [pair([...launchedHistory, voided])],
      entries: [entry("alpha")],
    });
    const note: DispatchPairNote = {
      intentId: "d1",
      to: "driver",
      threadId: ThreadId.make("thread-driver"),
      messageId: MessageId.make(expectedMessageId("d1")),
      from: "dp",
      kind: "deliver",
      body: "late",
      stage: "queued",
      at: AT,
    };
    yield* store.upsertNote("alpha", 3, note);

    expect(yield* next(2)).toEqual(["read", "history"]);
    expect(yield* next(2)).toEqual(restartReport);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    expect((yield* store.read).pairs.alpha?.notes).toEqual([{ ...note, stage: "void" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads the full history only at start and on each 60 s pass", () =>
  Effect.gen(function* () {
    const { bridge, next, signal, runs } = yield* setup({});

    expect(yield* next(2)).toEqual(["read", "history"]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    yield* signal;
    yield* TestClock.adjust(Duration.millis(250));
    expect(yield* next(1)).toEqual(["read"]);
    yield* TestClock.adjust(Duration.seconds(60));
    expect(yield* next(2)).toEqual(["read", "history"]);
    expect(runs.filter((args) => args[1] === "intents")).toEqual([
      ["pair", "intents", "--all", "--json"],
      ["pair", "intents", "--all", "--json"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "runs one pass for three signal changes within 250 ms, and a pass every 60 s without one",
  () =>
    Effect.gen(function* () {
      const { next, signal, readTimes } = yield* setup({});
      expect(yield* next(2)).toEqual(["read", "history"]);

      yield* signal;
      yield* TestClock.adjust(Duration.millis(100));
      yield* signal;
      yield* TestClock.adjust(Duration.millis(100));
      yield* signal;
      yield* TestClock.adjust(Duration.millis(250));
      expect(yield* next(1)).toEqual(["read"]);
      expect(readTimes).toEqual([0, 450]);

      yield* TestClock.adjust(Duration.millis(59_550));
      expect(yield* next(2)).toEqual(["read", "history"]);
      yield* TestClock.adjust(Duration.seconds(60));
      expect(yield* next(2)).toEqual(["read", "history"]);
      expect(readTimes).toEqual([0, 450, 60_000, 120_000]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("runs a pass every 5 s while a delivery is in flight and stops when none is", () =>
  Effect.gen(function* () {
    const pending = [deliver("d1", "driver", 2)];
    let started = false;
    const { next, readTimes, bridge } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      execute: () => Effect.succeed(outcome("queued", { delivery: "queued" })),
      observe: (_intent, previous) =>
        started ? { ...previous, stage: "accepted" } : outcome(null),
    });

    expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 queued"]);
    expect(yield* next(2)).toEqual(restartReport);
    yield* TestClock.adjust(Duration.seconds(5));
    expect(yield* next(2)).toEqual(["read", "observe d1"]);
    started = true;
    yield* TestClock.adjust(Duration.seconds(5));
    expect(yield* next(3)).toEqual(["read", "observe d1", "receipt d1 accepted"]);
    expect(yield* bridge.inFlight).toBe(0);

    for (let second = 15; second <= 60; second += 5) {
      yield* TestClock.adjust(Duration.seconds(5));
    }
    expect(yield* next(2)).toEqual(["read", "history"]);
    expect(readTimes).toEqual([0, 5_000, 10_000, 60_000]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "retries a locked receipt after 250 ms, 1 s and 4 s, then leaves it for the next pass",
  () =>
    Effect.gen(function* () {
      const pending = [deliver("d1", "driver", 2)];
      const locked = pairError(5, "locked");
      const { next, receipts } = yield* setup({
        pending: [pair(pending)],
        history: [pair([...launchedHistory, ...pending])],
        entries: [entry("alpha")],
        receiptAnswers: [locked, locked, locked, locked],
      });

      expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 accepted"]);
      yield* TestClock.adjust(Duration.millis(250));
      expect(yield* next(1)).toEqual(["receipt d1 accepted"]);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(yield* next(1)).toEqual(["receipt d1 accepted"]);
      yield* TestClock.adjust(Duration.seconds(4));
      expect(yield* next(1)).toEqual(["receipt d1 accepted"]);
      expect(yield* next(2)).toEqual(restartReport);
      // The 5 s in-flight pass picks the owed receipt up again, without sending the delivery twice.
      expect(yield* next(3)).toEqual(["read", "observe d1", "receipt d1 accepted"]);
      expect(receipts.map((written) => written.atMillis)).toEqual([0, 250, 1_250, 5_250, 5_250]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stops acting on an intent dp refuses with receipt_conflict", () =>
  Effect.gen(function* () {
    const first = deliver("d1", "driver", 2);
    const { script, bridge, next } = yield* setup({
      pending: [pair([first])],
      history: [pair([...launchedHistory, first])],
      entries: [entry("alpha")],
      receiptAnswers: [pairError(24, "receipt_conflict")],
    });

    expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 accepted"]);
    expect(yield* next(2)).toEqual(restartReport);
    expect(yield* bridge.inFlight).toBe(0);

    script.pending = [pair([first, deliver("d2", "driver", 3)])];
    yield* bridge.kick;
    expect(yield* next(3)).toEqual(["read", "execute d2", "receipt d2 accepted"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes operator-unbound on exit 4 and executes nothing more until a receipt succeeds",
  () =>
    Effect.gen(function* () {
      const pending = [deliver("d1", "driver", 2), deliver("d2", "driver", 3)];
      const unbound = pairError(4, "actor_unbound");
      const { bridge, next } = yield* setup({
        pending: [pair(pending)],
        history: [pair([...launchedHistory, ...pending])],
        entries: [entry("alpha")],
        receiptAnswers: [unbound, unbound],
      });
      const statuses = yield* Queue.unbounded<string>();
      yield* bridge.changes.pipe(
        Stream.runForEach((snapshot) => Queue.offer(statuses, snapshot.status)),
        Effect.forkScoped({ startImmediately: true }),
      );

      expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 accepted"]);
      expect(yield* next(2)).toEqual(restartReport);
      expect(yield* Queue.take(statuses)).toBe("ready");
      expect(yield* Queue.take(statuses)).toBe("operator-unbound");

      yield* bridge.kick;
      expect(yield* next(2)).toEqual(["read", "receipt d1 accepted"]);

      yield* bridge.kick;
      expect(yield* next(4)).toEqual([
        "read",
        "receipt d1 accepted",
        "execute d2",
        "receipt d2 accepted",
      ]);
      expect(yield* Queue.take(statuses)).toBe("ready");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reports a restart once, after the first ready pass, for running and degraded pairs only",
  () =>
    Effect.gen(function* () {
      const { script, bridge, next, runs } = yield* setup({
        status: "unreadable",
        entries: [
          entry("alpha"),
          entry("beta", { lifecycle: "degraded", state: "degraded" }),
          entry("gamma", { lifecycle: "proposed", state: "proposed", environment_id: "" }),
          entry("delta", { lifecycle: "stopped", state: "closed" }),
          entry("omega", { environment_id: "env-2" }),
        ],
      });

      expect(yield* next(1)).toEqual(["read"]);
      script.status = "ready";
      yield* bridge.kick;
      expect(yield* next(6)).toEqual([
        "read",
        "history",
        "host-event alpha",
        "recover alpha",
        "host-event beta",
        "recover beta",
      ]);
      expect(runs.find((args) => args[1] === "host-event")).toContain("--kind=server-restarted");

      yield* bridge.kick;
      expect(yield* next(1)).toEqual(["read"]);
      yield* bridge.kick;
      expect(yield* next(1)).toEqual(["read"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stores a delivery's note as sending before the send and each reported stage after", () =>
  Effect.gen(function* () {
    const pending = [
      deliver("d1", "driver", 2, { from: "supervisor", text: "framed", body: "Check the gate" }),
    ];
    const stageAtSend: Array<string | undefined> = [];
    const { bridge, next, store } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      execute: (_intent, _pair, current) =>
        current.read.pipe(
          Effect.map((document) => {
            stageAtSend.push(document.pairs.alpha?.notes[0]?.stage);
            return outcome("queued", { threadId: "thread-driver", delivery: "queued" });
          }),
        ),
      observe: (_intent, previous) => ({ ...previous, stage: "accepted" }),
    });
    const note = store.read.pipe(Effect.map((document) => document.pairs.alpha?.notes));

    expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 queued"]);
    expect(yield* next(2)).toEqual(restartReport);
    expect(stageAtSend).toEqual(["sending"]);
    expect(yield* note).toEqual([
      {
        intentId: "d1",
        to: "driver",
        threadId: "thread-driver",
        messageId: expectedMessageId("d1"),
        from: "supervisor",
        kind: "deliver",
        body: "Check the gate",
        stage: "queued",
        at: AT,
      },
    ]);

    yield* bridge.kick;
    expect(yield* next(3)).toEqual(["read", "observe d1", "receipt d1 accepted"]);
    expect((yield* note)?.map((stored) => stored.stage)).toEqual(["accepted"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lifts operator-unbound when dp then refuses the only owed receipt", () =>
  Effect.gen(function* () {
    const pending = [deliver("d1", "driver", 2), deliver("d2", "driver", 3)];
    const { bridge, next } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      receiptAnswers: [pairError(4, "actor_unbound"), pairError(24, "stale_generation")],
    });
    const statuses = yield* Queue.unbounded<string>();
    yield* bridge.changes.pipe(
      Stream.runForEach((snapshot) => Queue.offer(statuses, snapshot.status)),
      Effect.forkScoped({ startImmediately: true }),
    );

    expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 accepted"]);
    expect(yield* next(2)).toEqual(restartReport);
    expect(yield* Queue.take(statuses)).toBe("ready");
    expect(yield* Queue.take(statuses)).toBe("operator-unbound");

    yield* bridge.kick;
    expect(yield* next(4)).toEqual([
      "read",
      "receipt d1 accepted",
      "execute d2",
      "receipt d2 accepted",
    ]);
    expect(yield* Queue.take(statuses)).toBe("ready");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stays operator-unbound while another receipt is still owed after a refusal", () =>
  Effect.gen(function* () {
    const pending = [deliver("d1", "driver", 2), wake("w1", 2)];
    const unbound = pairError(4, "actor_unbound");
    // Both sends are held until both started, so neither refusal can pre-empt the other role.
    const bothSending = yield* Deferred.make<void>();
    let sending = 0;
    const { script, bridge, next, executed } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      receiptAnswers: [unbound, unbound, pairError(24, "receipt_conflict"), unbound],
      execute: () =>
        Effect.suspend(() =>
          ++sending === 2 ? Deferred.succeed(bothSending, undefined) : Effect.void,
        ).pipe(
          Effect.andThen(Deferred.await(bothSending)),
          Effect.andThen(Effect.succeed(outcome("accepted"))),
        ),
    });

    yield* next(6);
    expect(yield* next(2)).toEqual(restartReport);

    script.pending = [pair([...pending, deliver("d2", "driver", 3)])];
    yield* bridge.kick;
    const [read, ...retried] = yield* next(3);
    expect(read).toBe("read");
    expect(sorted(retried)).toEqual(["receipt d1 accepted", "receipt w1 accepted"]);

    yield* bridge.kick;
    const after = yield* next(4);
    expect(after[0]).toBe("read");
    expect(after.slice(2)).toEqual(["execute d2", "receipt d2 accepted"]);
    expect(executed).toHaveLength(3);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("while operator-unbound, executes nothing for any other role or pair", () =>
  Effect.gen(function* () {
    const first = deliver("d1", "driver", 2);
    const betaLaunched = launchedHistory.map((intent) => ({
      ...intent,
      id: `beta-${intent.id}`,
      initiative: "beta",
    }));
    const betaDeliver = { ...deliver("b1", "driver", 2), initiative: "beta" };
    const unbound = pairError(4, "actor_unbound");
    const { script, bridge, next, executed } = yield* setup({
      pending: [pair([first])],
      history: [pair([...launchedHistory, first]), pair(betaLaunched, { initiative: "beta" })],
      entries: [entry("alpha"), entry("beta", { lifecycle: "proposed" })],
      receiptAnswers: [unbound, unbound],
    });

    expect(yield* next(4)).toEqual(["read", "history", "execute d1", "receipt d1 accepted"]);
    expect(yield* next(2)).toEqual(restartReport);

    script.pending = [pair([first, wake("w1", 2)]), pair([betaDeliver], { initiative: "beta" })];
    yield* bridge.kick;
    expect(yield* next(2)).toEqual(["read", "receipt d1 accepted"]);
    expect(executed).toHaveLength(1);

    yield* bridge.kick;
    expect(yield* next(2)).toEqual(["read", "receipt d1 accepted"]);
    expect(sorted(yield* next(4))).toEqual([
      "execute b1",
      "execute w1",
      "receipt b1 accepted",
      "receipt w1 accepted",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "holds a wake and a reset until the launch is accepted, then runs them in seq order",
  () =>
    Effect.gen(function* () {
      const intents = [reset("r3", 3), launch("l-super", "supervisor", 1), wake("w2", 2)];
      let launchReady = false;
      const { bridge, next, store } = yield* setup({
        pending: [pair(intents)],
        history: [pair(intents)],
        entries: [entry("alpha")],
        execute: (intent) =>
          Effect.succeed(
            intent.kind === "launch"
              ? launchReady
                ? outcome("accepted", { threadId: "thread-supervisor", providerSessionId: "s1" })
                : outcome(null)
              : intent.id === "w2"
                ? outcome("queued", { delivery: "queued" })
                : outcome("accepted", { delivery: "started" }),
          ),
        observe: (_intent, previous) => ({ ...previous, stage: "accepted" }),
      });
      const notes = store.read.pipe(
        Effect.map((document) =>
          (document.pairs.alpha?.notes ?? []).toSorted((left, right) =>
            left.intentId < right.intentId ? -1 : 1,
          ),
        ),
      );
      const note = (intentId: string, kind: "wake" | "reset", body: string, stage: string) => ({
        intentId,
        to: "supervisor",
        threadId: "thread-supervisor",
        messageId: expectedMessageId(intentId),
        from: "dp",
        kind,
        body,
        stage,
        at: AT,
      });

      expect(yield* next(3)).toEqual(["read", "history", "execute l-super"]);
      expect(yield* next(2)).toEqual(restartReport);
      expect(yield* notes).toEqual([]);

      launchReady = true;
      yield* bridge.kick;
      expect(yield* next(5)).toEqual([
        "read",
        "execute l-super",
        "receipt l-super accepted",
        "execute w2",
        "receipt w2 queued",
      ]);
      expect(yield* notes).toEqual([note("w2", "wake", "wake w2", "queued")]);

      yield* bridge.kick;
      expect(yield* next(5)).toEqual([
        "read",
        "observe w2",
        "receipt w2 accepted",
        "execute r3",
        "receipt r3 accepted",
      ]);
      expect(yield* notes).toEqual([
        note("r3", "reset", "reset r3", "accepted"),
        note("w2", "wake", "wake w2", "accepted"),
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("after a restart, runs a pending wake then reset without relaunching the seat", () =>
  Effect.gen(function* () {
    const pending = [reset("r3", 3), wake("w2", 2)];
    const { next, executed } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
    });

    expect(yield* next(6)).toEqual([
      "read",
      "history",
      "execute w2",
      "receipt w2 accepted",
      "execute r3",
      "receipt r3 accepted",
    ]);
    expect(executed).toHaveLength(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("takes a delivery's text as its note body when it has no body", () =>
  Effect.gen(function* () {
    const pending = [deliver("d1", "driver", 2, { from: "supervisor", text: "Only text" })];
    const { next, store } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
    });

    yield* next(4);
    expect((yield* store.read).pairs.alpha?.notes[0]?.body).toBe("Only text");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "treats only current-generation intents without a terminal receipt as pending in the history",
  () =>
    Effect.gen(function* () {
      const earlier = <A extends DpPairIntent>(intent: A) => ({ ...intent, generation: 2 });
      const history = [
        launch("l-driver", "driver", 1, receipt("l-driver", "accepted")),
        earlier(launch("l-super-old", "supervisor", 1, receipt("l-super-old", "accepted"))),
        launch("l-super", "supervisor", 2, receipt("l-super", "failed")),
        wake("w1", 3),
        earlier(deliver("d-old", "driver", 2)),
        deliver("d-failed", "driver", 3, { text: "f" }, receipt("d-failed", "failed")),
        deliver("d-void", "driver", 4, { text: "v" }, receipt("d-void", "void")),
        deliver("d-done", "driver", 5, { text: "a" }, receipt("d-done", "accepted")),
        deliver("d-queued", "driver", 6, { text: "q" }, receipt("d-queued", "queued")),
      ];
      const { bridge, next } = yield* setup({
        history: [pair(history)],
        entries: [entry("alpha")],
        observe: () => outcome(null),
      });

      // The accepted driver launch has no session id yet, so it is observed as well.
      const first = yield* next(5);
      expect(first.slice(0, 2)).toEqual(["read", "history"]);
      expect(sorted(first.slice(2))).toEqual([
        "execute d-queued",
        "observe l-driver",
        "receipt d-queued accepted",
      ]);
      expect(yield* next(2)).toEqual(restartReport);
      yield* bridge.kick;
      expect(yield* next(2)).toEqual(["read", "observe l-driver"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("coalesces triggers that arrive during a pass into exactly one more pass", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const pending = [deliver("d1", "driver", 2)];
    const { script, bridge, next, signal, readTimes } = yield* setup({
      pending: [pair(pending)],
      history: [pair([...launchedHistory, ...pending])],
      entries: [entry("alpha")],
      execute: () => Deferred.await(gate).pipe(Effect.as(outcome("accepted"))),
    });

    expect(yield* next(3)).toEqual(["read", "history", "execute d1"]);
    yield* bridge.kick;
    yield* bridge.kick;
    yield* signal;
    yield* TestClock.adjust(Duration.millis(250));
    yield* bridge.kick;
    expect(readTimes).toHaveLength(1);

    script.pending = [];
    yield* Deferred.succeed(gate, undefined);
    expect(yield* next(4)).toEqual(["receipt d1 accepted", ...restartReport, "read"]);
    yield* TestClock.adjust(Duration.millis(1));
    expect(readTimes).toHaveLength(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("runs at most four roles at once across pairs", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const slugs = ["alpha", "beta", "gamma"];
    const pending = slugs.map((slug) =>
      pair(
        [deliver(`${slug}-d`, "driver", 2), wake(`${slug}-w`, 2)].map((intent) => ({
          ...intent,
          initiative: slug,
        })),
        { initiative: slug },
      ),
    );
    const history = pending.map((entryPair) => ({
      ...entryPair,
      intents: [
        ...launchedHistory.map((intent) => ({
          ...intent,
          id: `${entryPair.initiative}-${intent.id}`,
          initiative: entryPair.initiative,
        })),
        ...entryPair.intents,
      ],
    }));
    const { next, executed } = yield* setup({
      pending,
      history,
      entries: slugs.map((slug) => entry(slug, { lifecycle: "proposed" })),
      execute: () => Deferred.await(gate).pipe(Effect.as(outcome("accepted"))),
    });

    yield* next(6);
    yield* TestClock.adjust(Duration.millis(1));
    expect(executed).toHaveLength(4);

    yield* Deferred.succeed(gate, undefined);
    yield* next(8);
    expect(executed).toHaveLength(6);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("logs a failed restart report once and does not retry it", () => {
  const warnings: Array<string> = [];
  const logger = Logger.make((log) => {
    if (log.logLevel === "Warn") warnings.push(JSON.stringify(log.message));
  });
  return Effect.gen(function* () {
    const { bridge, next } = yield* setup({
      entries: [entry("alpha"), entry("beta")],
      verbAnswers: { "host-event alpha": pairError(24, "wrong_state") },
    });

    expect(yield* next(5)).toEqual([
      "read",
      "history",
      "host-event alpha",
      "host-event beta",
      "recover beta",
    ]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    yield* TestClock.adjust(Duration.seconds(60));
    expect(yield* next(2)).toEqual(["read", "history"]);
    yield* bridge.kick;
    expect(yield* next(1)).toEqual(["read"]);
    expect(warnings.filter((message) => message.includes("alpha"))).toHaveLength(1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
    ),
  );
});
