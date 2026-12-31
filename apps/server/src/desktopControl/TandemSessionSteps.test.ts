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

it.effect.each(["corrects the bubble", "rewords the step"] as const)(
  "a yes called an instruction waits for its end too when the same answer %s",
  (how) =>
    Effect.gen(function* () {
      const { session, decide, bubbleId, say, sent } = yield* asking;
      const step =
        how === "corrects the bubble"
          ? SEND_SAM
          : ({ action: "send", what: "I am late", to: "Sam Smith" } as const);
      const answer = decide({
        actions: [
          ...(how === "corrects the bubble"
            ? [{ kind: "steer", bubbleId, text: "Text Sam" } as const]
            : []),
          { kind: "approve", bubbleId, ...step },
          { kind: "approved", bubbleId, via: "instruction", words: "yes" },
        ],
      });
      const approvedTexts = Effect.map(Queue.clear(sent), (all) =>
        all.map(({ text }) => text).filter((text) => text.includes("[Approved by the user]")),
      );
      yield* say("yes");
      yield* answer;
      for (const _ of [1, 2, 3]) yield* say("yes");
      yield* TestClock.adjust("1 milli");
      assert.deepStrictEqual(yield* approvedTexts, []);
      yield* say("yes", true);
      yield* TestClock.adjust("1 milli");
      assert.lengthOf(yield* approvedTexts, 1);
      assert.lengthOf((yield* session.board).bubbles, 1);
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["spoken-yes", "instruction"],
  ["instruction", "spoken-yes"],
  ["instruction", "instruction"],
] as const)("a yes used as %s approves no second step as %s", ([first, second]) =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, say, step, sent } = yield* asking;
    const yes = (via: "spoken-yes" | "instruction") =>
      decide({ actions: [{ kind: "approved", bubbleId, via, words: "yes" }] });
    yield* say("yes", true);
    yield* yes(first);
    assert.strictEqual(yield* step, "sent");
    yield* Queue.clear(sent);
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM, to: "Kim" }] });
    yield* yes(second);
    yield* TestClock.adjust("1 milli");
    assert.isUndefined((yield* session.board).bubbles[0]?.approval?.approved);
    assert.strictEqual(yield* Queue.size(sent), 0);
    yield* say("yes", true, "u3");
    yield* yes(second);
    assert.include((yield* Queue.take(sent)).text, "send (Kim)");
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

/** A bubble that may text Sam only once they said so, and an utterance that says it. */
const instructing = Effect.gen(function* () {
  const made = yield* makeSession();
  const { session, decide, sent, approvals, reads } = made;
  const bubbleId = yield* started(session, decide);
  yield* Queue.takeAll(reads);
  const say = Effect.fnUntraced(function* (text: string, final = false, id = "u2") {
    // Speech recognition repeats itself, and the words count as settled after that.
    for (const _ of final ? [1] : [1, 2, 3]) yield* session.hear({ ...said(text, final), id });
  });
  const clear = decide(clearly(bubbleId));
  const alone = decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
  const keep = decide({ actions: [{ kind: "keep" }] });
  const step = Effect.gen(function* () {
    yield* TestClock.adjust("1 milli");
    if ((yield* Queue.size(sent)) > 0) return "sent";
    if ((yield* mayStep(approvals)) === "approved") return "broken";
    const { approval } = (yield* session.board).bubbles[0]!;
    return approval === undefined ? "nothing" : "asked";
  });
  return { ...made, bubbleId, say, clear, alone, keep, step };
});

it.effect.each(["alone", "keep"] as const)(
  "a request that goes on into something else sends nothing: %s",
  (answer) =>
    Effect.gen(function* () {
      const made = yield* instructing;
      const { say, clear, step } = made;
      yield* say("text Sam that I'm running late");
      yield* clear;
      yield* say("text Sam that I'm running late but check with me");
      yield* made[answer];
      assert.notStrictEqual(yield* step, "sent");
      yield* say("text Sam that I'm running late but check with me first", true);
      assert.notStrictEqual(yield* step, "sent");
      yield* made[answer];
      assert.strictEqual(yield* step, "asked");
    }).pipe(Effect.scoped),
);

it.effect("a clear request counts as its sentence ends, and not in a pause before that", () =>
  Effect.gen(function* () {
    const { say, clear, step } = yield* instructing;
    yield* say("text Sam that I'm running late");
    yield* clear;
    assert.strictEqual(yield* step, "nothing");
    // "um" is worth no answer of its own.
    yield* say("text Sam that I'm running late um", true);
    assert.strictEqual(yield* step, "sent");
  }).pipe(Effect.scoped),
);

it.effect("a clear request that goes on counts once the model gives it again", () =>
  Effect.gen(function* () {
    const { say, clear, step } = yield* instructing;
    yield* say("text Sam that I'm running late");
    yield* clear;
    yield* say("text Sam that I'm running late please");
    yield* clear;
    assert.strictEqual(yield* step, "nothing");
    yield* say("text Sam that I'm running late please", true);
    assert.strictEqual(yield* step, "sent");
  }).pipe(Effect.scoped),
);

it.effect.each(["again", "alone", "keep"] as const)(
  "a request without the words that could still change waits for the next answer: %s",
  (answer) =>
    Effect.gen(function* () {
      const { session, decide, bubbleId, say, alone, keep, step } = yield* instructing;
      const part = "text Sam that I'm running late";
      const whole = `${part} and bring cake`;
      yield* say(part);
      yield* session.hear({ ...said(whole), id: "u2" });
      yield* decide(clearly(bubbleId, "Running late", part));
      yield* say(whole, true);
      assert.strictEqual(yield* step, "nothing");
      yield* { again: decide(clearly(bubbleId, "Late, with cake", whole)), alone, keep }[answer];
      assert.strictEqual(yield* step, answer === "again" ? "sent" : "asked");
    }).pipe(Effect.scoped),
);

it.effect.each(["by click", "by click, for a new bubble", "by voice"] as const)(
  "a No %s holds when the step is then approved from what was said before it",
  (how) =>
    Effect.gen(function* () {
      const { session, decide, bubbleId, say, alone, approvals, sent } = yield* instructing;
      const words = "text Sam that I'm running late";
      const again = decide(
        how === "by click"
          ? clearly(bubbleId, "Running late", words)
          : { actions: [{ kind: "start", goal: "Tell Sam", clear: { ...SEND_SAM, words } }] },
      );
      const newest = Effect.map(session.board, ({ bubbles }) => bubbles.at(-1)!.approval);
      yield* say(words, true);
      yield* alone;
      if (how === "by voice") {
        yield* say("no don't", true, "u3");
        yield* decide({ actions: [{ kind: "pop", bubbleId }] });
      } else yield* approvals.declined((yield* newest)!.id);
      yield* TestClock.adjust("1 milli");
      yield* Queue.clear(sent);
      yield* again;
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Queue.size(sent), 0);
      assert.isUndefined((yield* newest)?.approved);
      // Asked for once more, it goes out.
      yield* say(words, true, "u4");
      yield* again;
      yield* TestClock.adjust("1 milli");
      assert.isDefined((yield* newest)?.approved);
    }).pipe(Effect.scoped),
);

it.effect("a No to a refused call's question is over once nobody can quote what came before", () =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, say, keep, approvals } = yield* instructing;
    const approval = Effect.map(session.board, ({ bubbles }) => bubbles[0]!.approval);
    yield* say("write to Sam", true);
    yield* approvals.check({
      threadId: THREAD,
      action: "send",
      tool: "t3_messaging_send",
      input: { personId: "p-sam", text: "Running late" },
    });
    yield* keep;
    yield* approvals.declined((yield* approval)!.id);
    yield* TestClock.adjust("1 minute");
    yield* say("text Kim the notes", true, "u3");
    const forKim = { action: "send", what: "The notes", to: "Kim" } as const;
    const words = "send Kim those notes";
    yield* decide({
      actions: [
        { kind: "approve", bubbleId, ...forKim },
        { kind: "approved", bubbleId, via: "instruction", words },
      ],
    });
    assert.isDefined((yield* approval)?.approved);
  }).pipe(Effect.scoped),
);

it.effect("a No to a named step holds after what they said before it is forgotten", () =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, say, approvals } = yield* instructing;
    const approval = Effect.map(session.board, ({ bubbles }) => bubbles[0]!.approval);
    const forSam = { action: "send", what: "Running late", to: "Sam" } as const;
    yield* say("write to Sam", true);
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...forSam }] });
    yield* approvals.declined((yield* approval)!.id);
    yield* TestClock.adjust("1 minute");
    yield* say("what is the weather", true, "u3");
    yield* decide({
      actions: [
        { kind: "approve", bubbleId, ...forSam },
        { kind: "approved", bubbleId, via: "instruction", words: "send it to Sam" },
      ],
    });
    assert.isUndefined((yield* approval)?.approved);
  }).pipe(Effect.scoped),
);

it.effect("a request is read to its end also when something was typed before that", () =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, say, keep, step, reads } = yield* instructing;
    const part = "text Sam that I'm running late";
    yield* say(part);
    yield* session.hear({ ...said(`${part} and bring cake`), id: "u2" });
    yield* decide(clearly(bubbleId, "Running late", part));
    yield* session.hear({ id: "typed:1", text: "open Stripe", final: true, typed: true });
    yield* decide(clearly(bubbleId, "Running late", part));
    yield* Queue.clear(reads);
    yield* say(`${part} and bring cake`, true);
    assert.strictEqual(yield* Queue.size(reads), 1);
    yield* keep;
    assert.strictEqual(yield* step, "asked");
  }).pipe(Effect.scoped),
);

it.effect.each(["sleeps", "loses its model"] as const)(
  "a request whose sentence never ended is a question when Tandem %s",
  (how) =>
    Effect.gen(function* () {
      const { session, decide, events, say, clear, step } = yield* instructing;
      yield* say("text Sam that I'm running late");
      yield* clear;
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
      assert.strictEqual(yield* step, "asked");
    }).pipe(Effect.scoped),
);

it.effect("a yes that answered one step approves no new one, whatever the model calls it", () =>
  Effect.gen(function* () {
    const { session, decide, bubbleId, alone, say, sent } = yield* instructing;
    yield* alone;
    yield* say("yes, and text Kim the notes", true);
    yield* decide({ actions: [{ kind: "approved", bubbleId, via: "spoken-yes", words: "yes" }] });
    assert.include((yield* Queue.take(sent)).text, "send (Sam)");
    const kim = { action: "send", what: "The notes", to: "Kim" } as const;
    const asks = (words: string) =>
      decide({
        actions: [
          { kind: "approve", bubbleId, ...kim },
          { kind: "approved", bubbleId, via: "instruction", words },
        ],
      });
    yield* decide({
      actions: [{ kind: "start", goal: "Text Kim", clear: { ...kim, words: "yes" } }],
    });
    const other = (yield* session.board).bubbles[1]!;
    assert.strictEqual(other.approval?.to, "Kim");
    assert.isUndefined(other.approval?.approved);
    yield* asks("yes");
    assert.deepStrictEqual(yield* lateNews(decide, sent), []);
    yield* asks("yes, and");
    assert.deepStrictEqual(yield* lateNews(decide, sent), []);
    // Its own words still do.
    yield* asks("text Kim the notes");
    assert.include((yield* Queue.take(sent)).text, "send (Kim)");
  }).pipe(Effect.scoped),
);

it.effect.each(["asks", "asks and approves", "approves"] as const)(
  "a bubble closed by the answer that %s about its step keeps it as a question",
  (how) =>
    Effect.gen(function* () {
      const { decide, bubbleId, alone, say, approvals, session, sent } = yield* instructing;
      if (how === "approves") yield* alone;
      else assert.strictEqual(yield* mayStep(approvals), "refused");
      yield* say(how === "approves" ? "yes never mind" : "text Sam I'm late never mind", true);
      const ask = { kind: "approve", bubbleId, ...SEND_SAM } as const;
      const approved = {
        asks: [],
        "asks and approves": [{ via: "instruction", words: "text Sam I'm late" }],
        approves: [{ via: "spoken-yes", words: "yes" }],
      } as const;
      yield* decide({
        actions: [
          { kind: "pop", bubbleId, why: "finished" },
          ...(how === "approves" ? [] : [ask]),
          ...approved[how].map((one) => ({ kind: "approved", bubbleId, ...one }) as const),
        ],
      });
      assert.deepStrictEqual(yield* lateNews(decide, sent), []);
      const [bubble] = (yield* session.board).bubbles;
      assert.strictEqual(bubble?.approval?.to, "Sam");
      assert.isUndefined(bubble?.approval?.approved);
    }).pipe(Effect.scoped),
);

it.effect("a clear request in a slip counts once the slip repeats it on the whole sentence", () =>
  Effect.gen(function* () {
    const { session, decide, launches, sent } = yield* makeSession();
    const slip = decide({
      actions: [{ kind: "keep" }],
      slip: { action: "Text", target: "Sam", clear: SEND_SAM },
    });
    yield* session.hear(said("text Sam"));
    yield* slip;
    assert.isUndefined((yield* Queue.take(launches)).approved);
    yield* session.hear(said("text Sam I'm late"));
    yield* slip;
    yield* session.hear(said("text Sam I'm late", true));
    assert.include((yield* Queue.take(sent)).text, "[Approved by the user] send (Sam)");
  }).pipe(Effect.scoped),
);

it.effect("a finished request is a question when the next sentence takes it back in time", () =>
  Effect.gen(function* () {
    const { say, clear, alone, step } = yield* instructing;
    yield* say("text Sam that I'm running late", true);
    yield* say("but check with me first", false, "u3");
    yield* clear;
    assert.strictEqual(yield* step, "nothing");
    yield* say("but check with me first okay", false, "u3");
    yield* alone;
    yield* say("but check with me first okay", true, "u3");
    assert.strictEqual(yield* step, "asked");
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

it.effect.each(["send both", "yes"])(
  "an answer to one of two questions doesn't reach the other an answer later: %s",
  (words) =>
    Effect.gen(function* () {
      const { session, decide, bubbleId, say, sent } = yield* asking;
      const kim = { ...SEND_SAM, to: "Kim" };
      const both = [SEND_SAM, kim].flatMap((step) => [
        { kind: "approve", bubbleId, ...step } as const,
        { kind: "approved", bubbleId, via: "instruction", words } as const,
      ]);
      yield* decide({ actions: both.filter(({ kind }) => kind === "approve") });
      yield* say(words, true);
      yield* decide({ actions: both.slice(0, 2) });
      yield* decide({ actions: both });
      yield* TestClock.adjust("1 milli");
      const texts = (yield* Queue.clear(sent)).map(({ text }) => text).join("\n");
      assert.include(texts, "send (Sam)");
      assert.notInclude(texts, "send (Kim)");
      const { approval } = (yield* session.board).bubbles[0]!;
      assert.include(approval, kim);
      assert.isUndefined(approval?.approved);
    }).pipe(Effect.scoped),
);

it.effect("one answer that names both recipients sends to both", () =>
  Effect.gen(function* () {
    const { decide, bubbleId, say, sent } = yield* asking;
    const kim = { ...SEND_SAM, to: "Kim" };
    yield* say("send both", true);
    yield* decide({
      actions: [SEND_SAM, kim].flatMap((step) => [
        { kind: "approve", bubbleId, ...step } as const,
        { kind: "approved", bubbleId, via: "instruction", words: "send both" } as const,
      ]),
    });
    yield* TestClock.adjust("1 milli");
    const texts = (yield* Queue.clear(sent)).map(({ text }) => text).join("\n");
    assert.include(texts, "send (Sam)");
    assert.include(texts, "send (Kim)");
  }).pipe(Effect.scoped),
);

/** As the real tool is called, which names a person by an id only. */
const TRY_SAM = { personId: "p-sam", text: "Running late" };
const TRY_KIM = { personId: "p-kim", text: "The budget is approved" };
const GOAL = "Open the production dashboard";

it.effect.each(["keep", "reply", "unreadable", "approve", "steer", "pop", "stop"] as const)(
  "a refused step waits on the board as a question, whatever the model answers: %s",
  (answer) =>
    Effect.gen(function* () {
      const { session, decide, events, reads, approvals } = yield* makeSession("conflict");
      const bubbleId = yield* started(session, decide);
      yield* Queue.takeAll(reads);
      const tries = (input: unknown) =>
        approvals.check({ threadId: THREAD, action: "send", tool: "t3_messaging_send", input });
      assert.strictEqual(yield* tries(TRY_SAM), "refused");
      assert.lengthOf(yield* Queue.takeAll(reads), 1);
      const asks = session.boards.pipe(
        Stream.filter(({ bubbles }) => bubbles[0]?.approval !== undefined),
        Stream.runHead,
      );
      if (answer === "keep") yield* decide({ actions: [{ kind: "keep" }] });
      if (answer === "reply")
        yield* decide({ actions: [{ kind: "reply", text: "It won't be sent until you say so." }] });
      if (answer === "unreadable") yield* Queue.offer(events, { kind: "undecided" });
      if (answer === "approve")
        yield* decide({ actions: [{ kind: "approve", bubbleId, ...SEND_SAM }] });
      if (answer === "steer")
        yield* decide({ actions: [{ kind: "steer", bubbleId, text: "Ask Kim instead" }] });
      if (answer === "pop") yield* decide({ actions: [{ kind: "pop", bubbleId }] });
      if (answer === "stop") yield* session.stop;
      if (answer === "unreadable") yield* asks;
      const { bubbles } = yield* session.board;
      if (answer === "steer" || answer === "pop" || answer === "stop") {
        assert.isUndefined(bubbles[0]?.approval);
        return;
      }
      const to = answer === "approve" ? "Sam" : GOAL;
      assert.deepInclude(bubbles[0]?.approval, { ...SEND_SAM, to, version: 1 });
      assert.isUndefined(bubbles[0]?.approval?.approved);
      assert.strictEqual(yield* tries(TRY_SAM), "refused");
    }).pipe(Effect.scoped),
);

it.effect(
  "a refused step the user said no to is not asked about again until there is new work",
  () =>
    Effect.gen(function* () {
      const { session, decide, approvals } = yield* makeSession();
      const bubbleId = yield* started(session, decide);
      const question = Effect.map(session.board, ({ bubbles }) => bubbles[0]?.approval);
      const keep = decide({ actions: [{ kind: "keep" }] });
      yield* mayStep(approvals);
      yield* keep;
      yield* approvals.declined((yield* question)!.id);
      yield* mayStep(approvals);
      yield* keep;
      assert.isUndefined(yield* question);
      yield* decide({ actions: [{ kind: "add", bubbleId, text: "Make it shorter" }] });
      yield* mayStep(approvals);
      yield* keep;
      assert.isDefined(yield* question);
    }).pipe(Effect.scoped),
);

/** A bubble that sends as the real tool does, with every step the board asks about. */
const sending = Effect.gen(function* () {
  const made = yield* makeSession();
  const { session, decide, approvals, sent } = made;
  const bubbleId = yield* started(session, decide);
  const tries = (input: unknown) =>
    approvals.check({ threadId: THREAD, action: "send", tool: "t3_messaging_send", input });
  const keep = decide({ actions: [{ kind: "keep" }] });
  const question = Effect.map(session.board, ({ bubbles }) => {
    const approval = bubbles[0]?.approval;
    return approval?.approved === undefined ? approval : undefined;
  });
  /** Says no to each question in turn. */
  const questions = Effect.gen(function* () {
    const all: Array<string> = [];
    for (let open = yield* question; open !== undefined; open = yield* question) {
      all.push(`${open.what} > ${open.to}`);
      yield* approvals.declined(open.id);
    }
    return all;
  });
  const told = TestClock.adjust("1 milli").pipe(
    Effect.andThen(Queue.clear(sent)),
    Effect.map((all) => all.map(({ text }) => text).join("\n")),
  );
  return { ...made, bubbleId, tries, keep, question, questions, told };
});
const FOR_KIM = { action: "send", what: "The budget is approved", to: "Kim" } as const;

it.effect.each(["no yes", "being heard", "before the card", "same answer"] as const)(
  "a yes to one refused message approves no other that the model asks about: %s",
  (yes) =>
    Effect.gen(function* () {
      const { session, decide, tries, keep, questions, told, bubbleId, question, approvals } =
        yield* sending;
      yield* tries(TRY_SAM);
      yield* keep;
      const shown = yield* question;
      yield* approvals.shown(shown!.id, 1);
      const forKim = { kind: "approve", bubbleId, ...FOR_KIM } as const;
      const yesTo = { kind: "approved", bubbleId, via: "spoken-yes", words: "yes" } as const;
      if (yes !== "no yes") {
        yield* TestClock.adjust("1 second");
        yield* session.hear({ ...said("yes", yes !== "being heard"), id: "u2" });
      }
      if (yes === "being heard") {
        yield* decide({ actions: [yesTo] });
        yield* decide({ actions: [forKim, yesTo] });
        yield* session.hear({ ...said("yes", true), id: "u2" });
      }
      if (yes === "before the card") {
        yield* decide({ actions: [forKim] });
        yield* decide({ actions: [yesTo] });
      }
      if (yes === "same answer") yield* decide({ actions: [forKim, yesTo] });
      if (yes === "no yes") {
        yield* decide({ actions: [forKim] });
        assert.deepEqual(yield* questions, [
          `Running late > ${GOAL}`,
          "The budget is approved > Kim",
        ]);
        return;
      }
      assert.strictEqual(yield* told, `[Approved by the user] send (${GOAL}): Running late`);
      assert.deepEqual(yield* questions, ["The budget is approved > Kim"]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["neither", TRY_KIM, undefined, [`Running late > ${GOAL}`, `The budget is approved > ${GOAL}`]],
  ["only Kim", TRY_KIM, FOR_KIM, ["The budget is approved > Kim", `Running late > ${GOAL}`]],
  [
    "neither, and both say the same",
    { ...TRY_KIM, text: "Running late" },
    undefined,
    [`Running late > ${GOAL}`, `Running late > ${GOAL}`],
  ],
] as const)(
  "two refused messages are two questions when the model asks about %s",
  ([, forKim, asks, expected]) =>
    Effect.gen(function* () {
      const { decide, tries, questions, bubbleId } = yield* sending;
      yield* tries(TRY_SAM);
      yield* tries(forKim);
      yield* decide({
        actions: [asks === undefined ? { kind: "keep" } : { kind: "approve", bubbleId, ...asks }],
      });
      assert.deepEqual(yield* questions, [...expected]);
    }).pipe(Effect.scoped),
);

it.effect("a message refused beside an open question is asked about, also after a no to that", () =>
  Effect.gen(function* () {
    const { approvals, tries, keep, question, questions } = yield* sending;
    yield* tries(TRY_SAM);
    yield* keep;
    yield* tries(TRY_KIM);
    yield* keep;
    assert.deepEqual(yield* questions, [
      `Running late > ${GOAL}`,
      `The budget is approved > ${GOAL}`,
    ]);
    // Neither comes back, but a third one does.
    yield* tries(TRY_SAM);
    yield* tries(TRY_KIM);
    yield* tries({ ...TRY_SAM, personId: "p-alex" });
    yield* keep;
    const third = yield* question;
    assert.strictEqual(third?.what, "Running late");
    yield* approvals.declined(third!.id);
    assert.isUndefined(yield* question);
  }).pipe(Effect.scoped),
);

it.effect("the model's words for a refused message take over its question, and no other's", () =>
  Effect.gen(function* () {
    const { decide, tries, keep, question, questions, bubbleId } = yield* sending;
    const words = { action: "send", what: 'the message "Running late"', to: "Sam" } as const;
    yield* tries(TRY_SAM);
    yield* keep;
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...words }] });
    assert.deepInclude(yield* question, { ...words, version: 2 });
    // Kim gets the same text, so the model's words could be for either.
    yield* tries({ ...TRY_KIM, text: "Running late" });
    yield* decide({ actions: [{ kind: "approve", bubbleId, ...words, to: "Kim" }] });
    assert.deepEqual(yield* questions, [
      'the message "Running late" > Sam',
      'the message "Running late" > Kim',
    ]);
  }).pipe(Effect.scoped),
);

const LONG_FOR_SAM = {
  ...TRY_SAM,
  text: "Hey Sam, I'm running about ten minutes late, sorry about that!",
};

it.effect.each(
  ["Running late", "a text that you're running ten minutes late"].flatMap((what) =>
    (["asks after it was refused", "asked before", "approves it"] as const).map(
      (how) => [what, how] as const,
    ),
  ),
)("a refused message that the model words as %s is asked about once: it %s", ([what, how]) =>
  Effect.gen(function* () {
    const { session, decide, tries, keep, questions, bubbleId } = yield* sending;
    const own = { kind: "approve", bubbleId, action: "send", what, to: "Sam" } as const;
    if (how === "asked before") yield* decide({ actions: [own] });
    yield* tries(LONG_FOR_SAM);
    if (how === "asked before") yield* keep;
    if (how === "asks after it was refused") yield* decide({ actions: [own] });
    if (how === "approves it") {
      yield* session.hear({ ...said("text Sam I'm late", true), id: "u2" });
      const words = "text Sam I'm late";
      yield* decide({
        actions: [own, { kind: "approved", bubbleId, via: "instruction", words }],
      });
    }
    // Kim's message is still one of its own.
    if (how !== "approves it") yield* tries(TRY_KIM);
    yield* keep;
    assert.deepEqual(
      yield* questions,
      how === "approves it" ? [] : [`${what} > Sam`, `The budget is approved > ${GOAL}`],
    );
    assert.strictEqual(yield* tries(LONG_FOR_SAM), how === "approves it" ? "approved" : "refused");
  }).pipe(Effect.scoped),
);

it.effect("a call that goes out leaves no question about itself", () =>
  Effect.gen(function* () {
    const { session, decide, tries, keep, question, bubbleId } = yield* sending;
    yield* tries(TRY_SAM);
    yield* keep;
    // In words that don't show it is the same message.
    const own = { action: "send", what: "a note about the delay", to: "Sam" } as const;
    yield* session.hear({ ...said("send it to Sam", true), id: "u2" });
    yield* decide({
      actions: [
        { kind: "approve", bubbleId, ...own },
        { kind: "approved", bubbleId, via: "instruction", words: "send it to Sam" },
      ],
    });
    assert.isDefined(yield* question);
    assert.strictEqual(yield* tries(TRY_SAM), "approved");
    assert.isUndefined(yield* question);
  }).pipe(Effect.scoped),
);

it.effect("a correction through the slip is new work, so its refused step is asked about", () =>
  Effect.gen(function* () {
    const { session, decide, approvals, threadEvents } = yield* makeSession();
    const slip = (target: string) => ({ action: "text", target, status: "Writing" });
    yield* session.hear(said("text Sam"));
    yield* decide({ actions: [], slip: slip("Sam") });
    yield* session.boards.pipe(
      Stream.filter(({ bubbles }) => bubbles[0]?.threadId === THREAD),
      Stream.runHead,
    );
    const question = Effect.map(session.board, ({ bubbles }) => bubbles[0]?.approval);
    const tries = approvals.check({
      threadId: THREAD,
      action: "send",
      tool: "t3_messaging_send",
      input: TRY_SAM,
    });
    const keep = decide({ actions: [{ kind: "keep" }], slip: slip("Sam") });
    yield* tries;
    yield* keep;
    yield* approvals.declined((yield* question)!.id);
    yield* tries;
    yield* keep;
    assert.isUndefined(yield* question);
    yield* Queue.offer(threadEvents, { kind: "stepped", threadId: THREAD });
    yield* TestClock.adjust("1 milli");
    // The bubble is on its way with Sam's message once more as the user corrects it.
    yield* tries;
    yield* session.hear(said("text Sam, no, Kim"));
    yield* decide({ actions: [], slip: slip("Kim") });
    assert.isUndefined(yield* question);
    assert.lengthOf((yield* session.board).bubbles, 1);
    yield* tries;
    yield* decide({ actions: [{ kind: "keep" }], slip: slip("Kim") });
    assert.deepInclude(yield* question, { what: "Running late", to: "text Kim" });
  }).pipe(Effect.scoped),
);
