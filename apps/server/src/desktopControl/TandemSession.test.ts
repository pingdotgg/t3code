import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemSessionLogEntry } from "@t3tools/contracts/tandemSession";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as DecisionEngine from "../bots/DecisionEngine.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TandemBubbles from "./TandemBubbles.ts";
import * as TandemCallClient from "./TandemCallClient.ts";
import * as TandemCallSource from "./TandemCallSource.ts";
import type { Answer, SourceEvent } from "./TandemDecisionSource.ts";
import * as TandemFallbackSource from "./TandemFallbackSource.ts";
import * as TandemSession from "./TandemSession.ts";
import * as TandemSessionLog from "./TandemSessionLog.ts";
import * as TandemSessionPill from "./TandemSessionPill.ts";

const THREAD = ThreadId.make("thread:bubble");

const said = (text: string, final = false) => ({ id: "u1", text, final, typed: false });

/** A session whose model, bubbles and decision engine are played by the test. */
const makeSession = (choice?: "conflict" | "addition") =>
  Effect.gen(function* () {
    const decider = yield* Deferred.make<(answer: Answer) => Effect.Effect<void>>();
    const events = yield* Queue.unbounded<SourceEvent>();
    const reads = yield* Queue.unbounded<string>();
    const threadEvents = yield* Queue.unbounded<TandemBubbles.BubbleEvent>();
    const logged = yield* Queue.unbounded<TandemSessionLogEntry>();
    const sent = yield* Queue.unbounded<{ readonly text: string; readonly restart: boolean }>();
    const session = yield* TandemSession.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ enableDesktopControl: true, tandemLiveSession: true }),
          Layer.succeed(TandemBubbles.TandemBubbles, {
            warm: Effect.void,
            launch: () => Effect.succeed(THREAD),
            send: ({ text, restart }) => Queue.offer(sent, { text, restart }).pipe(Effect.asVoid),
            interrupt: () => Effect.void,
            end: () => Effect.void,
            promote: (threadId) =>
              Queue.offer(threadEvents, { kind: "promoted", threadId }).pipe(Effect.asVoid),
            events: Stream.fromQueue(threadEvents),
          }),
          Layer.succeed(TandemFallbackSource.TandemFallback, {
            open: (situation, decide) =>
              Deferred.succeed(decider, decide).pipe(
                Effect.as({
                  path: "fallback" as const,
                  warm: Effect.void,
                  changed: () =>
                    situation.pipe(
                      Effect.flatMap(({ packet }) =>
                        Queue.offer(reads, `${packet.settled}|${packet.tentative}`),
                      ),
                      Effect.asVoid,
                    ),
                  stop: Effect.void,
                  events: Stream.fromQueue(events),
                }),
              ),
          }),
          Layer.effect(TandemCallSource.TandemCall, TandemCallSource.make).pipe(
            Layer.provide(
              Layer.succeed(TandemCallClient.TandemCallClient, {
                grant: Effect.succeed({ granted: false as const, reason: "not-enabled" as const }),
                onAccountChange: () => Effect.void,
              }),
            ),
          ),
          Layer.succeed(DecisionEngine.DecisionEngine, {
            decide: () =>
              choice === undefined
                ? Effect.fail(
                    new DecisionEngine.DecisionEngineError({ code: "TIMEOUT", message: "Slow." }),
                  )
                : Effect.succeed({
                    answers: { conflict: { type: "choice", choice } },
                    requestMs: 1,
                    totalMs: 1,
                  }),
          }),
          Layer.succeed(TandemSessionLog.TandemSessionLog, {
            append: (entry) => Queue.offer(logged, entry).pipe(Effect.asVoid),
          }),
        ),
      ),
    );
    return {
      session,
      decide: yield* Deferred.await(decider),
      events,
      sent,
      reads,
      threadEvents,
      logged,
    };
  });

const started = Effect.fnUntraced(function* (
  session: TandemSession.TandemSession["Service"],
  decide: (answer: Answer) => Effect.Effect<void>,
) {
  yield* session.hear(said("open the production dashboard"));
  yield* decide({ actions: [{ kind: "start", goal: "Open the production dashboard" }] });
  const board = yield* session.boards.pipe(
    Stream.filter(({ bubbles }) => bubbles[0]?.threadId === THREAD),
    Stream.runHead,
  );
  assert.isTrue(Option.isSome(board));
  return (yield* session.board).bubbles[0]!.id;
});

it.effect.each([
  { choice: "addition" as const, restart: false },
  { choice: "conflict" as const, restart: true },
  { choice: undefined, restart: true },
])(
  "restarts a bubble unless the decision engine calls the words an addition: $choice",
  ({ choice, restart }) =>
    Effect.gen(function* () {
      const { session, decide, sent } = yield* makeSession(choice);
      const bubbleId = yield* started(session, decide);
      yield* decide({ actions: [{ kind: "steer", bubbleId, text: "The staging one." }] });
      assert.strictEqual((yield* Queue.take(sent)).restart, restart);
    }).pipe(Effect.scoped),
);

it.effect("hands a finished request to the pill's thread when the model fails", () =>
  Effect.gen(function* () {
    const { session, events } = yield* makeSession();
    const output = yield* session.outputs.pipe(
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* session.hear(said("summarize my unread email", true));
    yield* Queue.offer(events, { kind: "failed", reason: "slow" });
    assert.deepStrictEqual(
      yield* Fiber.join(output),
      Option.some<TandemSession.SessionOutput>({
        kind: "last-resort",
        text: "summarize my unread email",
      }),
    );
    assert.isFalse(yield* session.hear({ ...said("and the calendar"), id: "u2" }));
    yield* session.opened;
    assert.isTrue(yield* session.hear({ ...said("and the calendar"), id: "u2" }));
  }).pipe(Effect.scoped),
);

it.effect("gives the pill's thread no request a second time when the helper sends it again", () =>
  Effect.gen(function* () {
    const { session, events } = yield* makeSession();
    const output = yield* session.outputs.pipe(
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    const request = { ...said("summarize my unread email", true), rev: 3 };
    yield* session.hear(request);
    yield* Queue.offer(events, { kind: "failed", reason: "slow" });
    assert.isTrue(Option.isSome(yield* Fiber.join(output)));
    assert.isTrue(yield* session.hear(request));
    // The thread sorts out the versions of what it is given itself.
    const next = { ...said("and the calendar", true), id: "u2", rev: 1 };
    assert.isFalse(yield* session.hear(next));
    assert.isFalse(yield* session.hear(next));
  }).pipe(Effect.scoped),
);

it.effect("asks once more when an utterance ends on words the model saw as tentative", () =>
  Effect.gen(function* () {
    const { session, reads } = yield* makeSession();
    yield* session.hear(said("never mind"));
    yield* session.hear(said("never mind", true));
    yield* session.hear(said("never mind", true));
    assert.deepStrictEqual(yield* Queue.takeAll(reads), ["|never mind", "never mind|"]);
  }).pipe(Effect.scoped),
);

it.effect("keeps a bubble that changed code as a normal thread the session no longer ends", () =>
  Effect.gen(function* () {
    const { session, decide, threadEvents, logged } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* Queue.offer(threadEvents, { kind: "changed-code", threadId: THREAD });
    assert.deepInclude(yield* Queue.take(logged), {
      bubbleId,
      threadId: THREAD,
      goal: "Open the production dashboard",
      outcome: { kind: "promoted" },
    });
    assert.deepInclude((yield* session.board).bubbles[0], { state: "promoted", threadId: THREAD });
    assert.deepStrictEqual(yield* session.workingThreads, []);
  }).pipe(Effect.scoped),
);

it.effect("leaves a bubble's own scratch files out of what makes it lasting work", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const outside = (
      fileName: string,
      ...changes: ReadonlyArray<{ path: string; oldPath?: string }>
    ) =>
      TandemBubbles.editsOutside(
        path,
        { fileName, changes: changes.map((change) => ({ operation: "update", ...change })) },
        ["/hub/scratch"],
      );
    assert.isFalse(outside("/hub/scratch/notes.md"));
    assert.isFalse(outside("2026-12-29-notes/draft.md"));
    assert.isTrue(outside("/hub/scratch-app/index.ts"));
    assert.isTrue(outside("../app/index.ts"));
    assert.isTrue(outside("notes.md", { path: "notes.md" }, { path: "/code/app/index.ts" }));
    assert.isTrue(outside("notes.md", { path: "notes.md", oldPath: "/code/app/notes.md" }));
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("asks nothing about Tandem's own voice, and hears the user talk over it", () =>
  Effect.gen(function* () {
    const { session, reads, events } = yield* makeSession();
    const output = yield* session.outputs.pipe(
      Stream.filter(({ kind }) => kind === "last-resort"),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* session.told("Sam wrote back, he is not free on Friday.", true);
    // "not" would otherwise cut off the answer on its way.
    yield* session.hear(said("Sam wrote back"));
    yield* session.hear(said("Sam wrote back he is not"));
    assert.deepStrictEqual(
      yield* Queue.takeAll(reads).pipe(Effect.timeoutOption(0)),
      Option.none(),
    );
    yield* session.hear(said("Sam wrote back he is not try Monday", true));
    assert.deepStrictEqual(yield* Queue.takeAll(reads), ["Sam wrote back he is not try Monday|"]);
    // An echo is never handed to the pill's thread either, before or after the model fails.
    yield* session.told("The refund went out this morning.", true);
    yield* session.hear({ ...said("the refund went out", true), id: "u2" });
    yield* Queue.offer(events, { kind: "failed", reason: "slow" });
    assert.deepStrictEqual(
      yield* Fiber.join(output),
      Option.some<TandemSession.SessionOutput>({
        kind: "last-resort",
        text: "Sam wrote back he is not try Monday",
      }),
    );
    assert.isTrue(yield* session.hear({ ...said("the refund went out", true), id: "u3" }));
    assert.isFalse(yield* session.hear({ ...said("the refund went out stop"), id: "u4" }));
  }).pipe(Effect.scoped),
);

it.effect("still asks again at the end of a request whose last words were not worth an ask", () =>
  Effect.gen(function* () {
    const { session, reads } = yield* makeSession();
    yield* session.hear(said("open the report"));
    yield* session.hear(said("open the report um"));
    yield* session.hear(said("open the report um", true));
    assert.deepStrictEqual(yield* Queue.takeAll(reads), [
      "|open the report",
      "open the report um|",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("takes no words while asleep, until the source hears the user call it back", () =>
  Effect.gen(function* () {
    const { session, decide, events, reads } = yield* makeSession();
    const outputs = yield* session.outputs.pipe(
      Stream.filter(({ kind }) => kind === "listen"),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* decide({ actions: [{ kind: "listen", state: "sleeping" }] });
    assert.isTrue(yield* session.hear(said("tell mom I'll call later", true)));
    yield* Queue.offer(events, { kind: "wake" });
    assert.deepStrictEqual(yield* Fiber.join(outputs), [
      { kind: "listen", state: "sleeping" },
      { kind: "listen", state: "listening" },
    ]);
    yield* session.hear({ ...said("open the dashboard"), id: "u2" });
    assert.deepStrictEqual(yield* Queue.takeAll(reads), ["|open the dashboard"]);
  }).pipe(Effect.scoped),
);

it.effect("has the pill sleep, wake or go off at once, and turns no microphone on", () =>
  Effect.gen(function* () {
    const { session, decide } = yield* makeSession();
    const told = yield* Queue.unbounded<string>();
    const tell = (line: string) => Queue.offer(told, line).pipe(Effect.asVoid);
    const pill = yield* TandemSessionPill.make({
      show: () => Effect.void,
      // A batch is running, so everything that waits for the helper's answer waits for its end.
      reply: () => Effect.never,
      listen: () => Effect.never,
      mood: () => Effect.never,
      screen: Effect.never,
      watch: Effect.never,
      reached: () => Effect.never,
      toThread: () => Effect.void,
      call: { send: (line) => tell(JSON.stringify(line)), gone: Stream.never },
    }).pipe(Effect.provideService(TandemSession.TandemSession, session));

    yield* Effect.yieldNow;

    yield* pill!.take({ kind: "listening", state: "off" });
    // Decided on words from before the user closed the microphone.
    yield* decide({ actions: [{ kind: "listen", state: "listening" }] });
    assert.strictEqual((yield* session.board).listening, "off");
    yield* pill!.take({ kind: "listening", state: "listening" });
    yield* decide({ actions: [{ kind: "listen", state: "sleeping" }] });
    assert.strictEqual(yield* Queue.take(told), '{"microphone":"sleeping"}');
    assert.isTrue(Option.isNone(yield* Queue.poll(told)));
    yield* pill!.take({ kind: "listening", state: "listening" });
    assert.strictEqual((yield* session.board).listening, "listening");

    yield* decide({
      actions: [
        { kind: "reply", text: "Turning off." },
        { kind: "listen", state: "off" },
      ],
    });
    assert.strictEqual(yield* Queue.take(told), '{"microphone":"off"}');
    yield* pill!.take({ kind: "listening", state: "listening" });
    assert.isFalse(yield* pill!.listen("off"));
    assert.strictEqual(yield* Queue.take(told), '{"microphone":"off"}');
  }).pipe(Effect.scoped),
);

it.effect("goes on hearing while the helper answers nothing, as during a batch", () =>
  Effect.gen(function* () {
    const { session, reads } = yield* makeSession();
    const pill = yield* TandemSessionPill.make({
      show: () => Effect.never,
      reply: () => Effect.void,
      listen: Effect.succeed,
      mood: () => Effect.never,
      screen: Effect.never,
      watch: Effect.never,
      reached: () => Effect.never,
      toThread: () => Effect.void,
    }).pipe(Effect.provideService(TandemSession.TandemSession, session));
    const utterance = (id: string, text: string) =>
      pill!.take({
        kind: "utterance",
        id,
        rev: 1,
        final: true,
        continuation: false,
        text,
        generation: 1,
      });
    yield* pill!.take({ kind: "opened" }).pipe(
      Effect.tap((taken) => Effect.sync(() => assert.isTrue(taken))),
      Effect.andThen(utterance("u1", "open the dashboard")),
      Effect.andThen(pill!.take({ kind: "prompt", text: "and the calendar", generation: 2 })),
      Effect.andThen(utterance("u2", "and the report")),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.lengthOf(yield* Queue.takeAll(reads), 3);
  }).pipe(Effect.scoped),
);

it("keeps a corrected bubble at work while its next run waits to start", () => {
  const [old, next] = [RunId.make("run:old"), RunId.make("run:next")];
  const ended = {
    kind: "run",
    threadId: THREAD,
    runId: old,
    status: "interrupted",
  } as const;
  assert.isTrue(TandemBubbles.wasReplaced(ended, { latestRunId: next }));
  assert.isFalse(TandemBubbles.wasReplaced(ended, { latestRunId: old }));
});
