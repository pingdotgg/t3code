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
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DecisionEngine from "../bots/DecisionEngine.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TandemApprovals from "./TandemApprovals.ts";
import * as TandemBubbles from "./TandemBubbles.ts";
import * as TandemCallClient from "./TandemCallClient.ts";
import * as TandemCallSource from "./TandemCallSource.ts";
import type { Answer, SourceEvent } from "./TandemDecisionSource.ts";
import * as TandemFallbackSource from "./TandemFallbackSource.ts";
import * as TandemQueue from "./TandemQueue.ts";
import type * as TandemReading from "./TandemReading.ts";
import * as TandemSession from "./TandemSession.ts";
import * as TandemSessionLog from "./TandemSessionLog.ts";
import * as TandemSessionPill from "./TandemSessionPill.ts";

const THREAD = ThreadId.make("thread:bubble");

const said = (text: string, final = false) => ({ id: "u1", text, final, typed: false });

/** A session whose model, bubbles and decision engine are played by the test. */
const makeSession = (
  choice?: "conflict" | "addition",
  /** Threads wait for this before the board hears of them. */
  mayLaunch: Effect.Effect<void> = Effect.void,
  /** And the decision engine for this. */
  mayJudge: Effect.Effect<void> = Effect.void,
  /** What a bubble's turns give once Stop looks for them. */
  turns: { readonly known: boolean; readonly cancel: Effect.Effect<void> } = {
    known: true,
    cancel: Effect.void,
  },
) =>
  Effect.gen(function* () {
    const decider = yield* Deferred.make<(answer: Answer) => Effect.Effect<void>>();
    const events = yield* Queue.unbounded<SourceEvent>();
    /** The source had no model when it failed, and has one now. */
    const recovered = yield* Ref.make(false);
    const reads = yield* Queue.unbounded<string>();
    const threadEvents = yield* Queue.unbounded<TandemBubbles.BubbleEvent>();
    const logged = yield* Queue.unbounded<TandemSessionLogEntry>();
    const sent = yield* Queue.unbounded<{ readonly text: string; readonly restart: boolean }>();
    const launches = yield* Queue.unbounded<{ readonly approved?: string }>();
    const interrupted = yield* Queue.unbounded<ThreadId>();
    const approvals = yield* TandemApprovals.TandemApprovals;
    const queue = yield* TandemQueue.TandemQueue;
    const session = yield* TandemSession.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(TandemQueue.TandemQueue, queue),
          Layer.succeed(TandemApprovals.TandemApprovals, approvals),
          ServerSettings.layerTest({ enableDesktopControl: true, tandemLiveSession: true }),
          Layer.succeed(TandemBubbles.TandemBubbles, {
            warm: Effect.void,
            launch: (input) =>
              Queue.offer(launches, input).pipe(Effect.andThen(mayLaunch), Effect.as(THREAD)),
            send: ({ text, restart }) => Queue.offer(sent, { text, restart }).pipe(Effect.asVoid),
            interrupt: (threadId) => Queue.offer(interrupted, threadId).pipe(Effect.as(turns)),
            isBubble: () => Effect.succeed(true),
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
                  recovered: Ref.get(recovered),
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
                : Effect.as(mayJudge, {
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
      session: {
        ...session,
        // No two things are said at the very same moment.
        hear: (words: TandemReading.Words) =>
          TestClock.adjust("1 milli").pipe(Effect.andThen(session.hear(words))),
      },
      decide: yield* Deferred.await(decider),
      events,
      recovered,
      sent,
      launches,
      interrupted,
      reads,
      threadEvents,
      logged,
      approvals,
      queue,
    };
  }).pipe(Effect.provide(Layer.merge(TandemQueue.layer, TandemApprovals.layer)));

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

it.effect(
  "takes the next request itself once a model is there, without the pill opening again",
  () =>
    Effect.gen(function* () {
      const { session, events, recovered, reads } = yield* makeSession();
      const output = yield* session.outputs.pipe(
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* session.hear(said("summarize my unread email", true));
      yield* Queue.offer(events, { kind: "failed", reason: "no model" });
      yield* Fiber.join(output);
      yield* Queue.takeAll(reads);
      assert.isFalse(yield* session.hear({ ...said("and the calendar"), id: "u2" }));
      yield* Ref.set(recovered, true);
      // The thread already works on the start of this one.
      assert.isFalse(
        yield* session.hear({ ...said("and the calendar for Friday", true), id: "u2" }),
      );
      assert.isTrue(yield* session.hear({ ...said("open the report"), id: "u3" }));
      assert.strictEqual((yield* session.board).path, "fallback");
      assert.deepStrictEqual(yield* Queue.takeAll(reads), ["|open the report"]);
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
    );
    assert.lengthOf(yield* Queue.takeAll(reads), 3);
  }).pipe(Effect.scoped),
);

const SEND_SAM = { action: "send", what: "Running late", to: "Sam" } as const;
const mayStep = (approvals: TandemApprovals.TandemApprovals["Service"]) =>
  approvals.check({ threadId: THREAD, action: "send", tool: "t3_messaging_send", input: {} });

it.effect("lets a bubble send on a clear instruction, and asks the model about any other", () =>
  Effect.gen(function* () {
    const { session, decide, reads, sent, approvals } = yield* makeSession("conflict");
    const bubbleId = yield* started(session, decide);
    yield* Queue.takeAll(reads);
    assert.strictEqual(yield* mayStep(approvals), "refused");
    assert.lengthOf(yield* Queue.takeAll(reads), 1);

    yield* session.hear(said("send it to Sam", true));
    yield* decide({
      actions: [
        { kind: "approve", bubbleId, ...SEND_SAM },
        { kind: "approved", bubbleId, via: "instruction" },
      ],
    });
    assert.include(
      (yield* Queue.take(sent)).text,
      "[Approved by the user] send (Sam): Running late",
    );
    assert.strictEqual(yield* mayStep(approvals), "approved");

    // What was approved was part of the work a correction replaces.
    yield* decide({ actions: [{ kind: "steer", bubbleId, text: "Ask Kim instead" }] });
    assert.strictEqual(yield* mayStep(approvals), "refused");
    assert.isUndefined((yield* session.board).bubbles[0]?.approval);
  }).pipe(Effect.scoped),
);

it.effect("counts a yes once its words can no longer change, and never one that was misheard", () =>
  Effect.gen(function* () {
    const { session, decide, sent, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
    const answer = (text: string, final = false) =>
      session.hear({ ...said(text, final), id: "u2" });
    const yes = decide({
      actions: [{ kind: "approved", bubbleId, via: "spoken-yes", words: "yes" }],
    });
    yield* answer("yes");
    yield* yes;
    assert.strictEqual(yield* mayStep(approvals), "refused");
    yield* answer("yesterday");
    yield* answer("yesterday", true);
    assert.strictEqual(yield* mayStep(approvals), "refused");

    yield* answer("yesterday no wait yes");
    yield* yes;
    yield* answer("yesterday no wait yes and check Stripe", true);
    assert.include((yield* Queue.take(sent)).text, "[Approved by the user]");
    assert.strictEqual(yield* mayStep(approvals), "approved");
  }).pipe(Effect.scoped),
);

it.effect(
  "sends the version that was on screen as they said yes, and tells what changed since",
  () =>
    Effect.gen(function* () {
      const { session, decide, sent, approvals } = yield* makeSession();
      const bubbleId = yield* started(session, decide);
      const ask = (what: string) =>
        decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM, what }] });
      yield* ask("Running late");
      const { id } = (yield* session.board).bubbles[0]!.approval!;
      yield* approvals.shown(id, 1);
      yield* TestClock.adjust("2 seconds");
      yield* ask("Running late, sorry");
      yield* approvals.shown(id, 2);
      yield* TestClock.adjust("300 millis");
      // Speech recognition is late: their voice ended before the second version appeared.
      yield* session.hear({ ...said("yes", true), id: "u2", quietMs: 500 });
      yield* decide({
        actions: [{ kind: "approved", bubbleId, via: "spoken-yes", words: "yes" }],
      });
      const { text } = yield* Queue.take(sent);
      assert.match(text, /^\[Approved by the user\] send \(Sam\): Running late\n/);
      assert.include(text, "changed since to: send (Sam): Running late, sorry");
    }).pipe(Effect.scoped),
);

const clearly = (bubbleId: string, what: string = SEND_SAM.what, words?: string): Answer => ({
  actions: [
    { kind: "approve", bubbleId, ...SEND_SAM, what },
    { kind: "approved", bubbleId, via: "instruction", ...(words && { words }) },
  ],
});
/** What a late approval would have reached the bubble with, once the board has nothing left to do. */
const lateNews = Effect.fnUntraced(function* (
  decide: (answer: Answer) => Effect.Effect<void>,
  sent: Queue.Dequeue<{ readonly text: string }>,
) {
  yield* decide({ actions: [] });
  return (yield* Queue.size(sent)) === 0
    ? []
    : (yield* Queue.takeAll(sent)).map(({ text }) => text);
});

it.effect("a correction reaches the bubble with the approvals given along with it", () =>
  Effect.gen(function* () {
    const { session, decide, sent, approvals } = yield* makeSession("conflict");
    const bubbleId = yield* started(session, decide);
    yield* session.hear({ ...said("no wait send it to Sam and Kim", true), id: "u2" });
    yield* decide({
      actions: [
        { kind: "steer", bubbleId, text: "Send it to Sam and Kim" },
        ...clearly(bubbleId).actions,
        { kind: "approve", bubbleId, ...SEND_SAM, to: "Kim" },
        { kind: "approved", bubbleId, via: "instruction" },
      ],
    });
    // On its own, an approval waits behind the turn that the correction starts.
    const { text, restart } = yield* Queue.take(sent);
    assert.isTrue(restart);
    assert.match(
      text,
      /^\[Correction.*Sam and Kim\n\n\[Approved.*send \(Sam\).*\n\n\[Approved.*send \(Kim\)/,
    );
    assert.deepStrictEqual(yield* lateNews(decide, sent), []);
    assert.strictEqual(yield* mayStep(approvals), "approved");
  }).pipe(Effect.scoped),
);

it.effect("a yes approves the step it was for, not another one asked before it was applied", () =>
  Effect.gen(function* () {
    const { session, decide, sent, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
    yield* approvals.shown((yield* session.board).bubbles[0]!.approval!.id, 1);
    yield* session.hear({ ...said("yes", true), id: "u2" });
    yield* decide({
      actions: [
        { kind: "approve", bubbleId, action: "delete", what: "Project X", to: "The Hub" },
        { kind: "approved", bubbleId, via: "spoken-yes", words: "yes" },
      ],
    });
    assert.include((yield* Queue.take(sent)).text, "send (Sam): Running late");
    assert.strictEqual(yield* mayStep(approvals), "approved");
    assert.strictEqual(
      yield* approvals.check({
        threadId: THREAD,
        action: "delete",
        tool: "t3_project_delete",
        input: {},
      }),
      "refused",
    );
    assert.strictEqual((yield* session.board).bubbles[0]?.approval?.what, "Project X");
  }).pipe(Effect.scoped),
);

it.effect("a settled yes leaves an instruction in the same answer waiting for its own words", () =>
  Effect.gen(function* () {
    const { session, decide, sent, launches } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* Queue.take(launches);
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
    yield* session.hear({ ...said("yes", true), id: "u2" });
    yield* session.hear({ ...said("delete the project spring"), id: "u3" });
    yield* decide({
      actions: [
        { kind: "approved", bubbleId, via: "spoken-yes", words: "yes" },
        {
          kind: "start",
          goal: "Delete the project spring",
          clear: { action: "delete", what: "Spring", to: "The Hub" },
        },
      ],
    });
    assert.include((yield* Queue.take(sent)).text, "send (Sam)");
    assert.isUndefined((yield* Queue.take(launches)).approved);
  }).pipe(Effect.scoped),
);

it.effect("an instruction that grows while it is heard is approved as it ended", () =>
  Effect.gen(function* () {
    const { session, decide, sent, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    const say = (text: string, final = false) => session.hear({ ...said(text, final), id: "u2" });
    yield* say("send Sam the spring");
    yield* decide(clearly(bubbleId, "The spring"));
    // The first words settle before the model has read the last one.
    yield* say("send Sam the spring notes");
    yield* say("send Sam the spring notes");
    yield* say("send Sam the spring notes");
    assert.strictEqual(yield* mayStep(approvals), "refused");
    yield* decide(clearly(bubbleId, "The spring notes"));
    yield* say("send Sam the spring notes", true);
    assert.strictEqual(
      (yield* Queue.take(sent)).text,
      "[Approved by the user] send (Sam): The spring notes",
    );
    assert.strictEqual(yield* mayStep(approvals), "approved");
  }).pipe(Effect.scoped),
);

it.effect.each(["sleeps", "loses its model"] as const)(
  "an approval still being heard never counts later: Tandem %s",
  (how) =>
    Effect.gen(function* () {
      const { session, decide, events, sent, approvals } = yield* makeSession();
      const bubbleId = yield* started(session, decide);
      yield* session.hear({ ...said("send it to Sam"), id: "u2" });
      yield* decide(clearly(bubbleId));
      if (how === "sleeps") {
        yield* decide({ actions: [{ kind: "listen", state: "sleeping" }] });
      } else {
        yield* Queue.offer(events, { kind: "failed", reason: "The model is away." });
        yield* session.boards.pipe(
          Stream.filter(({ path }) => path === "thread"),
          Stream.runHead,
        );
        yield* session.opened;
      }
      yield* TestClock.adjust("2 hours");
      yield* session.listens("listening");
      yield* session.hear({ ...said("what's the weather", true), id: "u3" });
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      assert.strictEqual(yield* mayStep(approvals), "refused");
    }).pipe(Effect.scoped),
);

it.effect("a used approval ends with its work, unless the next run is the session's own", () =>
  Effect.gen(function* () {
    const { session, decide, threadEvents, sent, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* session.hear({ ...said("send it to Sam", true), id: "u2" });
    yield* decide(clearly(bubbleId));
    yield* Queue.take(sent);
    const finishThenStart = Effect.fnUntraced(function* (own: boolean) {
      const statuses = yield* session.boards.pipe(
        Stream.map(({ bubbles }) => bubbles[0]?.status),
        Stream.dropWhile((status) => status !== "Done"),
        Stream.filter((status) => status === "Working"),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Queue.offer(threadEvents, {
        kind: "run",
        threadId: THREAD,
        runId: RunId.make("run:1"),
        status: "completed",
      });
      yield* Queue.offer(threadEvents, { kind: "started", threadId: THREAD, own });
      yield* Fiber.join(statuses);
      return yield* mayStep(approvals);
    });
    assert.strictEqual(yield* finishThenStart(true), "approved");
    assert.strictEqual(yield* finishThenStart(false), "refused");
  }).pipe(Effect.scoped),
);

it.effect("a bubble's first step waits until the board knows its thread", () =>
  Effect.gen(function* () {
    const recorded = yield* Deferred.make<void>();
    const { decide, launches, reads, approvals } = yield* makeSession(
      undefined,
      Deferred.await(recorded),
    );
    yield* decide({ actions: [{ kind: "start", goal: "Text Sam", clear: SEND_SAM }] });
    yield* Queue.take(launches);
    const early = yield* mayStep(approvals).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(recorded, undefined);
    assert.strictEqual(yield* Fiber.join(early), "approved");
    assert.strictEqual(yield* Queue.size(reads), 0);
  }).pipe(Effect.scoped),
);

it.effect("tells a bubble from before a restart that nobody will be asked", () =>
  Effect.gen(function* () {
    const { reads, approvals } = yield* makeSession();
    const verdict = yield* mayStep(approvals);
    assert.strictEqual(yield* Queue.size(reads), 0);
    assert.notInclude(TandemApprovals.refusal(verdict) ?? "", "asks them");
    assert.include(TandemApprovals.refusal(verdict) ?? "", "Not done");
  }).pipe(Effect.scoped),
);

it.effect("calls off a corrected bubble's desktop work before its next message goes out", () =>
  Effect.gen(function* () {
    const { session, decide, sent, queue } = yield* makeSession("conflict");
    const bubbleId = yield* started(session, decide);
    const lease = yield* queue.acquire(THREAD);
    const called = yield* Ref.make(false);
    yield* queue.onDrop(Ref.set(called, true));
    yield* decide({ actions: [{ kind: "steer", bubbleId, text: "Use Stripe" }] });
    yield* Queue.take(sent);
    assert.isTrue(yield* Ref.get(called));
    yield* queue.release(lease!);
  }).pipe(Effect.scoped),
);

it("keeps a bubble at work while its next run waits to start", () => {
  const [old, next] = [RunId.make("run:old"), RunId.make("run:next")];
  const ended = {
    kind: "run",
    threadId: THREAD,
    runId: old,
    status: "interrupted",
  } as const;
  assert.isTrue(TandemBubbles.wasReplaced(ended, { latestRunId: next }));
  assert.isFalse(TandemBubbles.wasReplaced(ended, { latestRunId: old }));
  const read = { ...ended, status: "completed" } as const;
  assert.isTrue(TandemBubbles.wasReplaced(read, { latestRunId: next }));
  // Words that waited for the turn to start leave their own run once they join it.
  const joined = { ...ended, runId: next, status: "cancelled" } as const;
  assert.isTrue(TandemBubbles.wasReplaced(joined, { latestRunId: old }));
  assert.isFalse(TandemBubbles.wasReplaced(joined, { latestRunId: next }));
});

const finishes = Effect.fnUntraced(function* (
  { board, boards }: TandemSession.TandemSession["Service"],
  threadEvents: Queue.Enqueue<TandemBubbles.BubbleEvent>,
  status: "completed" | "interrupted" = "completed",
) {
  yield* Queue.offer(threadEvents, {
    kind: "run",
    threadId: THREAD,
    runId: RunId.make("run:1"),
    status,
  });
  yield* boards.pipe(
    Stream.filter(({ bubbles }) => bubbles[0]?.state === "landed"),
    Stream.runHead,
  );
  return yield* board;
});

it.effect.each(["instruction", "spoken-yes"] as const)(
  "words that never got their end approve nothing once something else is said: %s",
  (via) =>
    Effect.gen(function* () {
      const { session, decide, sent, approvals } = yield* makeSession();
      const bubbleId = yield* started(session, decide);
      yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
      yield* session.hear({ ...said("yes send it"), id: "u2" });
      yield* decide({ actions: [{ kind: "approved", bubbleId, via }] });
      // The helper crashed, so nobody knows how that ended.
      yield* TestClock.adjust("2 hours");
      yield* session.hear({ ...said("what's the weather", true), id: "u3" });
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      assert.strictEqual(yield* mayStep(approvals), "refused");
    }).pipe(Effect.scoped),
);

it.effect("words nobody could read are in the next question, however late it comes", () =>
  Effect.gen(function* () {
    const { session, decide, events, reads, sent, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* session.hear({ ...said("send it to Sam"), id: "u2" });
    yield* decide(clearly(bubbleId));
    yield* session.hear({ ...said("send it to Sam actually don't send it", true), id: "u2" });
    yield* Queue.offer(events, { kind: "undecided" });
    yield* TestClock.adjust("40 seconds");
    // News that has nothing to do with those words, which an unreadable answer is about too.
    yield* session.noted("Task 1 finished.");
    yield* Queue.offer(events, { kind: "undecided" });
    yield* Queue.takeAll(reads);
    yield* session.reported(THREAD, "The text to Sam is ready.");
    assert.include(yield* Queue.take(reads), "actually don't send it");
    yield* decide({ actions: [{ kind: "keep" }] });
    assert.deepStrictEqual(yield* lateNews(decide, sent), []);
    assert.strictEqual(yield* mayStep(approvals), "refused");
  }).pipe(Effect.scoped),
);

it.effect("a clear request is a question once nobody could read how it went on", () =>
  Effect.gen(function* () {
    const { session, decide, events, sent } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* session.hear({ ...said("send it to Sam"), id: "u2" });
    yield* decide(clearly(bubbleId));
    yield* session.hear({ ...said("send it to Sam please", true), id: "u2" });
    yield* Queue.offer(events, { kind: "undecided" });
    yield* TestClock.adjust("10 minutes");
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
    yield* session.hear({ ...said("yes", true), id: "u3" });
    yield* decide({ actions: [{ kind: "approved", bubbleId, via: "spoken-yes", words: "yes" }] });
    assert.include((yield* Queue.take(sent)).text, "send (Sam): Running late");
  }).pipe(Effect.scoped),
);

it.effect.each(["asked", "heard", "approved", "corrected", "checked", "finished"] as const)(
  "stop ends a send at once, whatever became of it so far: %s",
  (stage) =>
    Effect.gen(function* () {
      const goesOn = yield* Deferred.make<void>();
      const waits = (at: typeof stage) => (at === stage ? Deferred.await(goesOn) : Effect.void);
      const made = yield* makeSession("conflict", waits("checked"), waits("corrected"));
      const { session, decide, sent, launches, interrupted, threadEvents, approvals } = made;
      const inBackground = Effect.forkChild({ startImmediately: true });
      let first = mayStep(approvals);
      if (stage === "checked") {
        yield* session.hear(said("send it to Sam", true));
        yield* decide({ actions: [{ kind: "start", goal: "Text Sam", clear: SEND_SAM }] });
        yield* Queue.take(launches);
        first = Fiber.join(yield* first.pipe(inBackground));
      } else {
        yield* started(session, decide);
        yield* session.hear({ ...said("send it to Sam", stage !== "heard"), id: "u2" });
        yield* decide(
          stage === "asked"
            ? { actions: [{ kind: "approve", bubbleId: "b1", ...SEND_SAM }] }
            : clearly("b1"),
        );
        // The message with the approval starts a turn, which can still be queued behind another.
        if (stage === "finished") yield* finishes(session, threadEvents);
        if (stage === "corrected") {
          const steer = { kind: "steer", bubbleId: "b1", text: "Ask Kim" } as const;
          yield* decide({ actions: [steer] }).pipe(inBackground);
        }
      }
      const stop = yield* session.stop.pipe(inBackground);
      if (stage !== "checked") assert.strictEqual(yield* first, "refused");
      yield* Deferred.succeed(goesOn, undefined);
      yield* Fiber.join(stop);
      assert.strictEqual(yield* first, "refused");
      assert.strictEqual(yield* Queue.take(interrupted), THREAD);
      const { approval, status } = (yield* session.board).bubbles[0]!;
      assert.isUndefined(approval);
      assert.strictEqual(status, stage === "finished" ? "Done" : "Stopped");

      yield* lateNews(decide, sent);
      yield* session.hear({ ...said("yes what's the weather", true), id: "u3" });
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      assert.strictEqual(yield* mayStep(approvals), "refused");
      yield* session.hear({ ...said("okay send it to Sam", true), id: "u4" });
      yield* decide(clearly("b1", SEND_SAM.what, "okay send it to Sam"));
      assert.include((yield* Queue.take(sent)).text, "send (Sam): Running late");
      assert.strictEqual(yield* mayStep(approvals), "approved");
    }).pipe(Effect.scoped),
);

it.effect(
  "work asked for after Stop starts, and what it can't undo needs words from after it",
  () =>
    Effect.gen(function* () {
      const { session, decide, launches } = yield* makeSession();
      const starts = (words?: string) =>
        decide({
          actions: [
            { kind: "start", goal: "Text Sam", clear: { ...SEND_SAM, ...(words && { words }) } },
          ],
        }).pipe(Effect.andThen(Queue.take(launches)));
      yield* session.hear(said("send it to Sam", true));
      yield* session.stop;
      yield* session.hear({ ...said("keep going", true), id: "u2" });
      assert.isUndefined((yield* starts("send it to Sam")).approved);
      assert.isUndefined((yield* starts()).approved);
      assert.include((yield* session.board).bubbles[0]?.approval, SEND_SAM);
      assert.include((yield* starts("keep going")).approved, "send (Sam)");
    }).pipe(Effect.scoped),
);

it.effect.each([undefined, "send it to Sam"])(
  "an old request is a question after Stop, however long ago it was, quoting %s",
  (words) =>
    Effect.gen(function* () {
      const { session, decide, sent, approvals } = yield* makeSession();
      const bubbleId = yield* started(session, decide);
      yield* session.hear({ ...said("send it to Sam", true), id: "u2" });
      yield* session.stop;
      yield* TestClock.adjust("40 seconds");
      yield* session.hear({ ...said("what is on my calendar", true), id: "u3" });
      yield* decide(clearly(bubbleId, SEND_SAM.what, words ?? "send this to Sam"));
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      assert.include((yield* session.board).bubbles[0]?.approval, SEND_SAM);
      assert.strictEqual(yield* mayStep(approvals), "refused");
    }).pipe(Effect.scoped),
);

it.effect("a cancel that never ends holds up neither the board nor what is asked for next", () =>
  Effect.gen(function* () {
    const { session, decide, sent } = yield* makeSession(undefined, undefined, undefined, {
      known: true,
      cancel: Effect.never,
    });
    const bubbleId = yield* started(session, decide);
    yield* session.stop;
    assert.strictEqual((yield* session.board).bubbles[0]?.status, "Stopped");
    yield* session.hear({ ...said("keep going", true), id: "u2" });
    yield* decide({ actions: [{ kind: "add", bubbleId, text: "Keep going" }] });
    assert.strictEqual((yield* Queue.take(sent)).text, "Keep going");
  }).pipe(Effect.scoped),
);

it.effect("a bubble whose turns can't be read is not shown as stopped until it is", () =>
  Effect.gen(function* () {
    const { session, decide, threadEvents } = yield* makeSession(undefined, undefined, undefined, {
      known: false,
      cancel: Effect.void,
    });
    const bubbleId = yield* started(session, decide);
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
    yield* session.stop;
    const { approval, status } = (yield* session.board).bubbles[0]!;
    assert.isUndefined(approval);
    assert.notStrictEqual(status, "Stopped");
    yield* finishes(session, threadEvents, "interrupted");
    assert.strictEqual((yield* session.board).bubbles[0]?.status, "Stopped");
  }).pipe(Effect.scoped),
);

it.effect("a step refused after Stop asks nobody until the bubble is back at work", () =>
  Effect.gen(function* () {
    const { session, decide, reads, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* session.stop;
    yield* Queue.takeAll(reads);
    assert.strictEqual(yield* mayStep(approvals), "refused");
    assert.strictEqual(yield* Queue.size(reads), 0);
    yield* session.hear({ ...said("keep going", true), id: "u2" });
    yield* decide({ actions: [{ kind: "add", bubbleId, text: "Keep going" }] });
    yield* Queue.takeAll(reads);
    assert.strictEqual(yield* mayStep(approvals), "refused");
    assert.strictEqual(yield* Queue.size(reads), 1);
  }).pipe(Effect.scoped),
);

it.effect("a step that failed was not done, so its approval is no old one", () =>
  Effect.gen(function* () {
    const { session, decide, sent, threadEvents, approvals } = yield* makeSession();
    const bubbleId = yield* started(session, decide);
    yield* session.hear({ ...said("send it to Sam", true), id: "u2" });
    yield* decide(clearly(bubbleId, SEND_SAM.what, "send it to Sam"));
    yield* Queue.take(sent);
    assert.strictEqual(yield* mayStep(approvals), "approved");
    yield* approvals.undone({
      threadId: THREAD,
      action: "send",
      tool: "t3_messaging_send",
      input: {},
    });
    yield* finishes(session, threadEvents);
    yield* session.hear({ ...said("did that go out", true), id: "u3" });
    yield* decide(clearly(bubbleId, SEND_SAM.what, "send it to Sam"));
    assert.isDefined((yield* session.board).bubbles[0]?.approval?.approved);
    assert.strictEqual(yield* mayStep(approvals), "approved");
  }).pipe(Effect.scoped),
);

it.effect.each([undefined, "please send this to Sam", "send it to Sam"])(
  "a finished send is asked about until the user says it again, quoting %s",
  (words) =>
    Effect.gen(function* () {
      const { session, decide, sent, threadEvents, approvals } = yield* makeSession();
      const bubbleId = yield* started(session, decide);
      const again = clearly(bubbleId, SEND_SAM.what, words);
      yield* session.hear({ ...said("send it to Sam", true), id: "u2" });
      yield* decide(again);
      yield* Queue.take(sent);
      // The same words read once more are the same approval.
      yield* decide(again);
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      yield* finishes(session, threadEvents);
      yield* session.hear({ ...said("thanks", true), id: "u3" });
      yield* decide(again);
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      const { approval } = (yield* session.board).bubbles[0]!;
      assert.include(approval, SEND_SAM);
      assert.isUndefined(approval?.approved);
      yield* session.hear({ ...said("send it again", true), id: "u4" });
      yield* decide(clearly(bubbleId, SEND_SAM.what, "send it again"));
      assert.include((yield* Queue.take(sent)).text, "send (Sam): Running late");
      assert.strictEqual(yield* mayStep(approvals), "approved");
      yield* finishes(session, threadEvents);
      // With only new words to go on, there is no old yes to mistake for one.
      yield* TestClock.adjust("40 seconds");
      yield* session.hear({ ...said("and once more", true), id: "u5" });
      yield* decide(clearly(bubbleId, SEND_SAM.what, "send it to Sam"));
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      yield* decide(clearly(bubbleId));
      assert.include((yield* Queue.take(sent)).text, "send (Sam): Running late");
    }).pipe(Effect.scoped),
);
