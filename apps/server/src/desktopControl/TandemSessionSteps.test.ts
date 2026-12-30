import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TandemApprovals from "./TandemApprovals.ts";
import * as TandemBubbles from "./TandemBubbles.ts";
import type { Answer } from "./TandemDecisionSource.ts";
import * as TandemSession from "./TandemSession.ts";
import { makeSession, said, started, THREAD } from "./TandemSession.testkit.ts";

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

/** A bubble that asks whether to text Sam, and an utterance that answers it. */
const asking = Effect.gen(function* () {
  const made = yield* makeSession();
  const { session, decide, sent, approvals, reads } = made;
  const bubbleId = yield* started(session, decide);
  yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
  yield* Queue.takeAll(reads);
  const say = (text: string, final = false, id = "u2") =>
    session.hear({ ...said(text, final), id });
  const yes = decide({
    actions: [{ kind: "approved", bubbleId, via: "spoken-yes", words: "yes" }],
  });
  const keep = decide({ actions: [{ kind: "keep" }] });
  /** What became of the step, once nothing is left to do. */
  const step = Effect.gen(function* () {
    yield* TestClock.adjust("1 milli");
    const told = yield* Queue.size(sent);
    const { approval } = (yield* session.board).bubbles[0]!;
    const check = yield* mayStep(approvals);
    if (approval === undefined) return "gone";
    const isSent = approval.approved !== undefined && told === 1 && check === "approved";
    return isSent ? "sent" : approval.approved === undefined && told === 0 ? "asked" : "broken";
  });
  const asks = Effect.map(Queue.clear(reads), (all) => all.length);
  return { ...made, bubbleId, say, yes, keep, step, asks };
});

it.effect("a yes at the start of a sentence for someone else sends nothing", () =>
  Effect.gen(function* () {
    const { say, yes, keep, step } = yield* asking;
    yield* say("yes");
    yield* yes;
    for (const _ of [1, 2, 3]) yield* say("yes");
    assert.strictEqual(yield* step, "asked");
    yield* say("yes honey dinner");
    yield* keep;
    yield* say("yes honey dinner at six is fine", true);
    assert.strictEqual(yield* step, "asked");
    yield* keep;
    assert.strictEqual(yield* step, "asked");
    // The question is still theirs to answer.
    yield* say("yes", true, "u3");
    yield* yes;
    assert.strictEqual(yield* step, "sent");
  }).pipe(Effect.scoped),
);

it.effect("a yes that the model calls an instruction waits for the end of its sentence too", () =>
  Effect.gen(function* () {
    const { decide, bubbleId, say, keep, step } = yield* asking;
    const yes = decide({
      actions: [{ kind: "approved", bubbleId, via: "instruction", words: "yes" }],
    });
    yield* say("yes");
    yield* yes;
    for (const _ of [1, 2, 3]) yield* say("yes");
    assert.strictEqual(yield* step, "asked");
    yield* say("yes honey");
    yield* keep;
    for (const _ of [1, 2, 3]) yield* say("yes honey dinner");
    assert.strictEqual(yield* step, "asked");
    yield* say("yes honey dinner at six is fine", true);
    yield* keep;
    assert.strictEqual(yield* step, "asked");

    yield* say("yes", false, "u3");
    yield* yes;
    assert.strictEqual(yield* step, "asked");
    yield* say("yes", true, "u3");
    assert.strictEqual(yield* step, "sent");
  }).pipe(Effect.scoped),
);

it.effect("a yes that was used approves no second step when the next yes was misheard", () =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, say, yes, step, sent } = yield* asking;
    yield* say("yes", true);
    yield* yes;
    assert.strictEqual(yield* step, "sent");
    yield* Queue.clear(sent);
    const forKim = { ...SEND_SAM, to: "Kim" };
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...forKim }] });
    yield* say("yeah", false, "u3");
    yield* decide({
      actions: [{ kind: "approved", bubbleId, via: "spoken-yes", words: "yeah" }],
    });
    yield* say("yard work is done", true, "u3");
    yield* yes;
    yield* TestClock.adjust("1 milli");
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.deepInclude(approval, forKim);
    assert.isUndefined(approval?.approved);
    assert.strictEqual(yield* Queue.size(sent), 0);

    yield* say("yes", true, "u4");
    yield* yes;
    assert.include((yield* Queue.take(sent)).text, "send (Kim)");
  }).pipe(Effect.scoped),
);

it.effect("a yes counts as its sentence ends, without another question if all of it was read", () =>
  Effect.gen(function* () {
    const { say, yes, step, asks } = yield* asking;
    yield* say("yes");
    yield* yes;
    assert.strictEqual(yield* step, "asked");
    yield* say("yes", true);
    assert.strictEqual(yield* step, "sent");
    yield* yes;
    yield* asks;
    yield* say("what's the weather", true, "u3");
    yield* yes;
    assert.strictEqual(yield* step, "sent");
  }).pipe(Effect.scoped),
);

it.effect("a yes with more after it counts once the model has read all of it", () =>
  Effect.gen(function* () {
    const { say, yes, step, asks } = yield* asking;
    yield* say("yes");
    yield* yes;
    yield* say("yes send it");
    yield* yes;
    assert.strictEqual(yield* step, "asked");
    yield* asks;
    // "um" is worth no question of its own.
    yield* say("yes send it um", true);
    assert.strictEqual(yield* asks, 1);
    assert.strictEqual(yield* step, "asked");
    yield* yes;
    assert.strictEqual(yield* step, "sent");
  }).pipe(Effect.scoped),
);

it.effect("a yes that is taken back in the same sentence sends nothing", () =>
  Effect.gen(function* () {
    const { say, yes, keep, step } = yield* asking;
    yield* say("yes");
    yield* yes;
    yield* say("yes actually no", true);
    assert.strictEqual(yield* step, "asked");
    yield* keep;
    assert.strictEqual(yield* step, "asked");
  }).pipe(Effect.scoped),
);

it.effect("a step dropped at No stays dropped when the whole sentence is judged a yes", () =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, say, yes, sent, approvals } = yield* asking;
    yield* say("no");
    yield* decide({ actions: [{ kind: "pop", bubbleId }] });
    yield* Queue.clear(sent);
    yield* say("no don't send it", true);
    yield* yes;
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(yield* Queue.size(sent), 0);
    assert.notStrictEqual(yield* mayStep(approvals), "approved");
    assert.lengthOf((yield* session.board).bubbles, 0);
  }).pipe(Effect.scoped),
);

it.effect.each(["never", "unreadable", "asleep", "stopped", "declined", "typed"] as const)(
  "a yes in a sentence that goes on: %s",
  (then) =>
    Effect.gen(function* () {
      const { session, approvals, say, yes, step, events, asks } = yield* asking;
      yield* say("yes");
      yield* yes;
      for (const _ of [1, 2, 3]) yield* say("yes");
      if (then === "never") yield* say("what's the weather", true, "u3");
      if (then === "asleep") yield* session.listens("sleeping");
      if (then === "stopped") yield* session.stop;
      const { approval } = (yield* session.board).bubbles[0]!;
      if (then === "declined") yield* approvals.declined(approval!.id);
      if (then === "unreadable") {
        yield* say("yes honey", true);
        yield* Queue.offer(events, { kind: "undecided" });
      }
      if (then === "typed") {
        yield* session.hear({ id: "typed:1", text: "yes", final: true, typed: true });
        yield* yes;
      }
      yield* asks;
      const gone = then === "stopped" || then === "declined";
      assert.strictEqual(yield* step, gone ? "gone" : then === "typed" ? "sent" : "asked");
      if (then === "typed") return;
      yield* say("yes", true);
      assert.strictEqual(yield* step, gone ? "gone" : "asked");
      if (then !== "unreadable") return;
      // Their words approved nothing yet, so they still can.
      yield* yes;
      assert.strictEqual(yield* step, "sent");
    }).pipe(Effect.scoped),
);

it.effect.each(["news was answered", "news had an unreadable answer", "the yes was read"] as const)(
  "a yes is asked about again when its sentence ends after %s",
  (when) =>
    Effect.gen(function* () {
      const { session, say, yes, keep, step, asks, events } = yield* asking;
      yield* say("yes");
      for (const _ of [1, 2, 3]) yield* say("yes");
      if (when !== "the yes was read") {
        yield* yes;
        yield* session.reported(THREAD, "The text to Sam is ready.");
        if (when === "news was answered") yield* keep;
        else yield* Queue.offer(events, { kind: "undecided" });
        yield* TestClock.adjust("1 milli");
        yield* asks;
        yield* say("yes", true);
      } else {
        yield* session.reported(THREAD, "The text to Sam is ready.");
        yield* asks;
        // "um" is worth no question, and the answer about "yes" is still on its way.
        yield* say("yes um", true);
        assert.strictEqual(yield* asks, 0);
        yield* yes;
      }
      assert.strictEqual(yield* asks, 1);
      assert.strictEqual(yield* step, "asked");
      yield* asks;
      yield* yes;
      assert.strictEqual(yield* asks, 0);
      assert.strictEqual(yield* step, "sent");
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
    yield* yes;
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
    const { session, decide, sent, approvals, queue } = yield* makeSession("conflict");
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
    /** What the bubble waits for the screen as, on its next turn. */
    const waitsAs = Effect.gen(function* () {
      const other = yield* queue.acquire(ThreadId.make("thread:other"));
      const turn = yield* queue.acquire(THREAD).pipe(Effect.forkChild({ startImmediately: true }));
      const view = yield* queue.views.pipe(
        Stream.filter(({ waiting }) => waiting.length === 1),
        Stream.runHead,
      );
      yield* queue.release(other!);
      yield* queue.release((yield* Fiber.join(turn))!);
      return Option.getOrThrow(view).waiting[0]!.kind;
    });
    assert.deepStrictEqual([yield* waitsAs, yield* waitsAs], ["correction", "approved"]);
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
