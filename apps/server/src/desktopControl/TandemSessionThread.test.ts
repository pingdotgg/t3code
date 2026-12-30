import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { askText } from "./TandemRules.ts";
import type * as TandemSession from "./TandemSession.ts";
import { onThread, PILL_THREAD, said, started, THREAD, withPill } from "./TandemSession.testkit.ts";

const ASKED = "The notes are ready. Send them to Kim?";

/** What the model was last asked, as it reads it. */
const readBy = Effect.fnUntraced(function* (made: Effect.Success<typeof onThread>) {
  const packet = yield* made.packet;
  return packet === undefined ? "" : askText(packet);
});

/** The thread asked something, and the pill is about to leave it. */
const thatAsked = Effect.gen(function* () {
  const made = yield* onThread;
  yield* made.says("u1", "mail the notes to Kim");
  yield* made.session.reported(PILL_THREAD, ASKED);
  yield* made.session.told(ASKED, false);
  yield* Ref.set(made.free, true);
  return made;
});

it.effect("stop ends what the thread asked, also if it says so only now", () =>
  Effect.gen(function* () {
    const made = yield* thatAsked;
    yield* made.session.stop;
    yield* made.session.reported(PILL_THREAD, ASKED);
    yield* made.says("u2", "yes please do");
    const read = yield* readBy(made);
    assert.include(read, "yes please do");
    assert.notInclude(read, "Kim");
  }).pipe(Effect.scoped),
);

it.effect("a question of the thread stays however long it takes, and says how old it is", () =>
  Effect.gen(function* () {
    const made = yield* thatAsked;
    yield* TestClock.adjust("5 hours");
    yield* made.says("u2", "yes");
    const read = yield* readBy(made);
    assert.include(read, "They said (5 hours ago): mail the notes to Kim");
    assert.include(read, `Tandem answered (5 hours ago): ${ASKED}`);
  }).pipe(Effect.scoped),
);

it.effect("a new chat learns what the thread asked, and what was said to it since", () =>
  Effect.gen(function* () {
    const made = yield* thatAsked;
    const { says, decide, fresh } = made;
    yield* says("u2", "no not yet");
    yield* decide({ actions: [{ kind: "keep" }] });
    yield* TestClock.adjust("10 minutes");
    yield* says("u3", "what's the weather");
    assert.notInclude(yield* readBy(made), "Kim");
    yield* decide({ actions: [{ kind: "keep" }] });
    yield* Ref.set(fresh, true);
    yield* says("u4", "open the calendar");
    const read = yield* readBy(made);
    assert.include(read, ASKED);
    assert.include(read, "no not yet");
    // Said just now, so not among what was dealt with.
    assert.strictEqual(read.split("open the calendar").length, 2);
  }).pipe(Effect.scoped),
);

it.effect("keeps the request for the thread's answer when something else is decided first", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    const { session, decide, says, free, recovered, fails, pill } = made;
    yield* started(session, decide);
    yield* fails;
    yield* Ref.set(recovered, true);
    yield* says("u2", "mail the notes to Kim");
    yield* pill.take({ kind: "opened" });
    yield* session.reported(THREAD, "The dashboard is open.");
    yield* decide({ actions: [{ kind: "keep" }] });
    yield* session.reported(PILL_THREAD, ASKED);
    yield* session.told(ASKED, false);
    yield* Ref.set(free, true);
    yield* says("u3", "yes");
    const read = yield* readBy(made);
    assert.include(read, "mail the notes to Kim");
    assert.include(read, ASKED);
  }).pipe(Effect.scoped),
);

it.effect("shows the thread's answers in order, with every request they can be for", () =>
  Effect.gen(function* () {
    const made = yield* onThread;
    const { session, says, free } = made;
    yield* says("u1", "mail the notes to Kim");
    yield* says("u2", "what is the weather");
    yield* session.reported(ThreadId.make("thread:other"), "The build passed.");
    yield* session.reported(PILL_THREAD, ASKED);
    yield* session.reported(PILL_THREAD, "It is sunny.");
    yield* session.told(ASKED, false);
    yield* Ref.set(free, true);
    yield* says("u3", "yes");
    const read = yield* readBy(made);
    const places = ["mail the notes to Kim", "what is the weather", ASKED, "It is sunny."].map(
      (text) => read.indexOf(text),
    );
    assert.isTrue(places.every((place) => place >= 0));
    assert.deepStrictEqual(
      places,
      [...places].sort((a, b) => a - b),
    );
    assert.notInclude(read, "The build passed.");
  }).pipe(Effect.scoped),
);

const passesOn = Effect.fnUntraced(function* (
  { pill, utterance }: Effect.Success<typeof withPill>,
  id: string,
  text: string,
) {
  const event = utterance(id, text);
  assert.isFalse(yield* pill.take(event));
  const passed = yield* pill.passOn(event);
  return {
    text: "text" in passed ? passed.text : "",
    already: "already" in passed ? (passed.already ?? "") : "",
  };
});

it.effect("tells the thread what bubbles took on, and what the user closed or stopped", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    const { session, decide, says, fails, launches } = made;
    const bubbleId = yield* started(session, decide);
    yield* session.hear({ ...said("also add the sales chart"), id: "u2" });
    yield* decide({ actions: [{ kind: "add", bubbleId, text: "Add the sales chart" }] });
    yield* session.hear({ ...said("also add the sales chart check Stripe tell Sam"), id: "u2" });
    yield* decide({
      actions: [
        { kind: "start", goal: "Check Stripe" },
        { kind: "start", goal: "Tell Sam" },
      ],
    });
    yield* Queue.takeN(launches, 3);
    const stripe = (yield* session.board).bubbles.find(({ goal }) => goal === "Check Stripe");
    yield* session.pop(stripe!.id);
    yield* session.stop;
    yield* says("u2", "also add the sales chart check Stripe tell Sam and", false);
    yield* fails;
    const { already } = yield* passesOn(
      made,
      "u2",
      "also add the sales chart check Stripe tell Sam and open my mail",
    );
    assert.include(already, "Add the sales chart");
    assert.match(already, /Check Stripe: .*closed/);
    assert.notMatch(already, /Check Stripe: Working/);
    assert.match(already, /Tell Sam: .*user stopped/);
  }).pipe(Effect.scoped),
);

it.effect("gives the thread only what was said after Stop of an utterance that spans it", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    yield* made.session.hear({ ...said("mail the notes to Kim"), id: "u1" });
    yield* made.session.stop;
    // Recognition runs behind, so these are the last words before Stop.
    yield* made.session.hear({ ...said("mail the notes to Kim now"), id: "u1", quietMs: 500 });
    yield* made.fails;
    const { text } = yield* passesOn(made, "u1", "mail the notes to Kim now open the calendar");
    assert.strictEqual(text, "open the calendar");
    // Nothing was said after it.
    yield* made.session.hear({ ...said("delete the old report"), id: "u2" });
    yield* made.session.stop;
    assert.isTrue(yield* made.says("u2", "delete the old report"));
  }).pipe(Effect.scoped),
);

it.effect("says so when the thread gets a request that nobody could read hours ago", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    const { session, says, events } = made;
    const output = yield* session.outputs.pipe(
      Stream.filter(
        (one): one is Extract<TandemSession.SessionOutput, { kind: "last-resort" }> =>
          one.kind === "last-resort",
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* says("u1", "summarize my email");
    yield* Queue.offer(events, { kind: "undecided" });
    yield* TestClock.adjust("5 hours");
    yield* says("u2", "what's the weather");
    // The model is told as well, as it is asked about both.
    assert.match(yield* readBy(made), /summarize my email" .*5 hours ago/);
    yield* Queue.offer(events, { kind: "failed", reason: "slow" });
    const { text } = yield* Fiber.join(output);
    assert.match(text, /^what's the weather\n\n\[.*5 hours ago.*\] summarize my email$/);
  }).pipe(Effect.scoped),
);
