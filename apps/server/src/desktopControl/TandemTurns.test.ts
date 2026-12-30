import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SpeechCleanupTagger from "../speech/cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "../speech/SpeechModelStore.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import * as DesktopControl from "./DesktopControl.ts";
import * as TandemQueue from "./TandemQueue.ts";
import * as TandemTurns from "./TandemTurns.ts";

const MAIL = ThreadId.make("thread:mail");
const STRIPE = ThreadId.make("thread:stripe");
const NOTES = ThreadId.make("thread:notes");

const waitFor = (
  queue: TandemQueue.TandemQueue["Service"],
  ready: (view: TandemQueue.QueueView) => boolean,
) => queue.views.pipe(Stream.filter(ready), Stream.runHead);

it.effect("serves corrections, then approved actions, then the rest in the order they came", () =>
  Effect.gen(function* () {
    const queue = yield* TandemQueue.TandemQueue;
    const served: Array<string> = [];
    const first = yield* queue.acquire(STRIPE);
    const turn = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const lease = yield* queue.acquire(threadId);
        served.push(threadId);
        if (lease !== undefined) yield* queue.release(lease);
      }).pipe(Effect.forkChild({ startImmediately: true }));
    const others = [ThreadId.make("a"), ThreadId.make("b"), NOTES, MAIL];
    const fibers = yield* Effect.forEach(others, turn);
    yield* waitFor(queue, ({ waiting }) => waiting.length === 4);
    yield* queue.favour(NOTES, "approved");
    yield* queue.favour(MAIL, "correction");
    yield* queue.release(first!);
    yield* Effect.forEach(fibers, Fiber.join);
    assert.deepStrictEqual(served, [MAIL, NOTES, "a", "b"]);
  }).pipe(Effect.provide(TandemQueue.layer)),
);

/** A Mac with one window for each app, and turns on it. */
const makeScreen = Effect.gen(function* () {
  /** How long the user's mouse and keyboard have been quiet. */
  const idle = yield* Ref.make(60_000);
  const queue = yield* TandemQueue.TandemQueue;
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  const windows = new Map(
    [
      [1, "Mail"],
      [2, "Stripe"],
    ].map(([windowId, app]) => [
      windowId,
      { windowId, app, title: `${app}`, displayId: 1, bounds, minimized: false },
    ]),
  );
  let front = 1;
  const turns = yield* TandemTurns.make(
    {
      info: Effect.map(Ref.get(idle), (userIdleMs) => ({
        displays: [],
        front: null,
        pointer: { x: 0, y: 0 },
        accessibility: true,
        screenRecording: true,
        ink: [],
        userIdleMs,
      })),
      extended: (op, params) =>
        Effect.sync(() => {
          if (op === "manage_window") front = Number(params["windowId"]);
          const listed = [...windows.values()].map((window) => ({
            ...window,
            frontmost: window.windowId === front,
          }));
          return op === "manage_window"
            ? { result: { ok: true } }
            : { result: { windows: listed, total: listed.length, truncated: false } };
        }),
    },
    Effect.succeed(true),
  );
  return {
    idle,
    queue,
    turns,
    windows,
    inFront: () => windows.get(front)?.app,
    open: (windowId: number) => void (front = windowId),
  };
});

it.effect("a bubble gets its own window back after another one's slice", () =>
  Effect.gen(function* () {
    const { queue, turns, windows, inFront, open } = yield* makeScreen;
    const look = (threadId: ThreadId) => turns.use(threadId, (turn) => turn.look);
    yield* look(MAIL);
    yield* turns.use(STRIPE, (turn) =>
      turn.take({ fresh: true }).pipe(Effect.tap(() => Effect.sync(() => open(2)))),
    );
    const slices = yield* turns.use(
      MAIL,
      Effect.fnUntraced(function* (turn) {
        const before = [yield* turn.take({ fresh: false }), inFront()];
        const other = yield* turns
          .use(STRIPE, (stripe) =>
            stripe.take({ fresh: false }).pipe(Effect.map((seen) => [seen, inFront()])),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* waitFor(queue, ({ waiting }) => waiting.length === 1);
        yield* turn.pass(1);
        assert.isTrue(yield* queue.othersWait, "a slice that isn't over keeps the screen");
        yield* turn.pass(4);
        return [before, yield* Fiber.join(other), [yield* turn.take({ fresh: false }), inFront()]];
      }),
    );
    assert.deepStrictEqual(slices, [
      [true, "Mail"],
      [true, "Stripe"],
      [true, "Mail"],
    ]);

    yield* turns.use(STRIPE, (turn) => turn.take({ fresh: false }));
    windows.set(1, { ...windows.get(1)!, title: "Another message" });
    assert.isFalse(yield* turns.use(MAIL, (turn) => turn.take({ fresh: false })));
    yield* look(MAIL);
    assert.isTrue(yield* turns.use(MAIL, (turn) => turn.take({ fresh: false })));
  }).pipe(Effect.scoped, Effect.provide(TandemQueue.layer)),
);

it.effect("a bubble brings its window forward only once the user has stopped typing", () =>
  Effect.gen(function* () {
    const { idle, turns, inFront, open } = yield* makeScreen;
    yield* turns.use(MAIL, (turn) => turn.look);
    yield* turns.use(STRIPE, (turn) => turn.take({ fresh: true }));
    open(2);
    yield* Ref.set(idle, 0);
    const looked = yield* turns
      .use(NOTES, (turn) => turn.look)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Fiber.join(looked);
    const taking = yield* turns
      .use(MAIL, (turn) => turn.take({ fresh: false }))
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(inFront(), "Stripe");
    yield* Ref.set(idle, 1000);
    yield* TestClock.adjust("1 second");
    assert.isTrue(yield* Fiber.join(taking));
    assert.strictEqual(inFront(), "Mail");
  }).pipe(Effect.scoped, Effect.provide(TandemQueue.layer)),
);

it.effect("a call interrupted as it gets the screen gives it back", () =>
  Effect.gen(function* () {
    const { queue, turns } = yield* makeScreen;
    // The scheduler yields after every step, so each round interrupts one step later.
    for (let steps = 0; steps < 250; steps++) {
      const call = yield* turns
        .use(MAIL, (turn) => turn.take({ fresh: true }).pipe(Effect.andThen(Effect.never)))
        .pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
          Effect.forkChild({ startImmediately: true }),
        );
      for (let step = 0; step < steps; step++) yield* Effect.yieldNow;
      yield* Fiber.interrupt(call);
      const view = yield* queue.views.pipe(Stream.runHead);
      assert.isNull(Option.getOrThrow(view).driving, `interrupted after ${steps} steps`);
    }
  }).pipe(Effect.scoped, Effect.provide(TandemQueue.layer)),
);

const step = (kind: "hold" | "release" | "open" | "wait", seconds = 0) => ({
  step:
    kind === "hold"
      ? ({ kind, button: "left", flags: 0 } as const)
      : kind === "open"
        ? ({ kind, app: "Mail" } as const)
        : kind === "wait"
          ? ({ kind, seconds } as const)
          : ({ kind } as const),
});

it("a slice never ends while a button is held down", () => {
  const lengths = (run: Parameters<typeof TandemTurns.slicesOf>[0]) =>
    TandemTurns.slicesOf(run).map((slice) => slice.length);
  assert.deepStrictEqual(lengths(Array.from({ length: 6 }, () => step("open"))), [4, 2]);
  assert.deepStrictEqual(
    lengths([
      step("open"),
      step("open"),
      step("hold"),
      step("open"),
      step("wait", 3),
      step("release"),
      step("open"),
    ]),
    [6, 1],
  );
});

/** Plays the helper: a batch runs until it is cancelled. */
const SCRIPT = `
const say = (value) => console.log(JSON.stringify(value));
const seen = [];
let running;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.op !== "info") seen.push(request.op);
  if (request.op === "act") {
    running = request.id;
    say({ event: "heard" });
  } else if (request.op === "cancel-act") {
    if (running !== undefined) say({ id: running, ok: true, results: [], stopped: "cancelled" });
    running = undefined;
  } else say({ id: request.id, ok: true, listening: seen.join() === "act,cancel-act,pointer-home,act,cancel-act,pointer-home,listening" });
});
`;

it.effect(
  "dropping a bubble or ending its call stops the batch, and the helper stays in step",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const path = `${directory}/helper`;
      yield* fs.writeFileString(path, `#!${process.execPath}\n${SCRIPT}`);
      yield* fs.chmod(path, 0o755);
      yield* Effect.gen(function* () {
        const queue = yield* TandemQueue.TandemQueue;
        const mac = yield* DesktopControl.MacHelper;
        const turns = yield* TandemTurns.make(mac, Effect.succeed(true));
        const acting = Effect.fnUntraced(function* () {
          const running = yield* started;
          const batch = yield* turns
            .use(MAIL, (turn) =>
              turn
                .take({ fresh: true })
                .pipe(Effect.andThen(mac.act([{ kind: "wait", seconds: 60 }], 0, turn.allowed))),
            )
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(running);
          return batch;
        });
        const started = Effect.gen(function* () {
          const heard = yield* Deferred.make<void>();
          yield* mac.prompts.pipe(
            Stream.runForEach(() => Deferred.succeed(heard, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
          return heard;
        });

        const corrected = yield* acting();
        yield* queue.drop(MAIL, "corrected");
        assert.strictEqual((yield* Fiber.join(corrected)).stopped, "cancelled");
        const refused = yield* turns
          .use(MAIL, (turn) => turn.take({ fresh: true }))
          .pipe(Effect.flip);
        assert.include(refused.message, "corrected");
        yield* queue.admit(MAIL);

        yield* Fiber.interrupt(yield* acting());
        assert.isTrue(yield* mac.listening(true));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            TandemQueue.layer,
            DesktopControl.layerMacHelper.pipe(
              Layer.provide(
                Layer.succeed(HostProcess.Environment, { T3CODE_DESKTOP_CONTROL_HELPER: path }),
              ),
              // Only hearing on Windows asks for these.
              Layer.provide(
                SpeechService.layer.pipe(
                  Layer.provide(SpeechCleanupTagger.layer),
                  Layer.provideMerge(SpeechModelStore.layer),
                  Layer.provide(FetchHttpClient.layer),
                  Layer.provide(NodeCrypto.layerSecureRandom),
                ),
              ),
              Layer.provide(ServerSettingsService.layerTest()),
              Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tandem-turns-" })),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
