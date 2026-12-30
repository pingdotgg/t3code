import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { askText, STOPPED } from "./TandemRules.ts";
import type * as TandemSession from "./TandemSession.ts";
import {
  makeSession,
  onThread,
  PILL_THREAD,
  said,
  started,
  THREAD,
  withPill,
} from "./TandemSession.testkit.ts";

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

/** What the thread gets once no model can decide. */
const lastResort = (session: TandemSession.TandemSession["Service"]) =>
  session.outputs.pipe(
    Stream.filter(
      (one): one is Extract<TandemSession.SessionOutput, { kind: "last-resort" }> =>
        one.kind === "last-resort",
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.forkChild({ startImmediately: true }),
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
    note: "sessionNote" in passed ? (passed.sessionNote ?? "") : "",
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
    const { note } = yield* passesOn(
      made,
      "u2",
      "also add the sales chart check Stripe tell Sam and open my mail",
    );
    assert.include(note, "Add the sales chart");
    assert.match(note, /Check Stripe: .*closed/);
    assert.notMatch(note, /Check Stripe: Working/);
    assert.match(note, /Tell Sam: .*user stopped/);
  }).pipe(Effect.scoped),
);

it.effect("gives the thread the whole utterance that Stop came in the middle of, and says so", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    yield* made.session.hear({ ...said("mail the notes to Kim"), id: "u1" });
    yield* made.session.stop;
    // Recognition runs behind, so these are the last words before Stop.
    yield* made.session.hear({ ...said("mail the notes to Kim now"), id: "u1", quietMs: 500 });
    yield* made.fails;
    const spans = "mail the notes to Kim now open the calendar";
    const { text, note } = yield* passesOn(made, "u1", spans);
    assert.strictEqual(text, spans);
    assert.match(note, /pressed Stop .*"mail the notes to Kim now"/);
    // Nothing was said after it.
    yield* made.session.hear({ ...said("delete the old report"), id: "u2" });
    yield* made.session.stop;
    assert.isTrue(yield* made.says("u2", "delete the old report"));
  }).pipe(Effect.scoped),
);

it.effect("a draft is not all that was heard before Stop", () =>
  Effect.gen(function* () {
    const made = yield* onThread;
    yield* made.session.hear({ ...said("look at this then delete the report"), id: "u1" });
    yield* made.says("u1", "look at this then", false);
    yield* made.says("u0", "good morning", false);
    yield* made.session.stop;
    assert.isTrue(yield* made.says("u1", "look at this then", false));
    const spans = "look at this then delete the report open my mail";
    const { text, note } = yield* passesOn(made, "u1", spans);
    assert.strictEqual(text, spans);
    assert.match(note, /pressed Stop .*"look at this then delete the report"/);
  }).pipe(Effect.scoped),
);

it.effect("keeps the don't of words that recognition rewrote across Stop, on either path", () =>
  Effect.gen(function* () {
    const spans = "Email Kim at 5:30 don't delete the report";
    const made = yield* withPill;
    yield* made.session.hear({ ...said("email Kim at five thirty"), id: "u1" });
    yield* made.session.stop;
    assert.isTrue(yield* made.says("u1", spans));
    const read = yield* readBy(made);
    assert.include(read, spans);
    assert.match(read, /pressed Stop .*"email Kim at five thirty"/);
    const clear = {
      action: "delete",
      what: "the report",
      to: "the report",
      words: "delete the report",
    } as const;
    yield* made.decide({ actions: [{ kind: "start", goal: "Delete the report", clear }] });
    assert.isUndefined((yield* Queue.take(made.launches)).approved);

    const other = yield* onThread;
    yield* other.session.hear({ ...said("email Kim at five thirty"), id: "u1" });
    yield* other.session.stop;
    const { text, note } = yield* passesOn(other, "u1", spans);
    assert.strictEqual(text, spans);
    assert.include(note, "email Kim at five thirty");
  }).pipe(Effect.scoped),
);

const NO = "no don't send them";
const refusals: Record<string, (made: Effect.Success<typeof onThread>) => Effect.Effect<unknown>> =
  {
    "a quiet spell": ({ says }) => says("u2", NO),
    "no final version": ({ session }) => session.hear({ ...said(NO), id: "u2" }),
    "many more words": ({ says, decide }) =>
      Effect.gen(function* () {
        yield* says("u2", NO);
        yield* decide({ actions: [{ kind: "keep" }] });
        for (let index = 0; index < 51; index++) yield* says(`more${index}`, "open the next one");
      }),
  };

it.effect.each(Object.keys(refusals))(
  "a new chat never gets the thread's question without the no it got: %s",
  (way) =>
    Effect.gen(function* () {
      const made = yield* withPill;
      yield* started(made.session, made.decide);
      yield* made.fails;
      yield* Ref.set(made.recovered, true);
      yield* made.says("u1", "mail the notes to Kim");
      yield* made.session.reported(PILL_THREAD, ASKED);
      yield* Ref.set(made.free, true);
      yield* refusals[way]!(made);
      yield* made.decide({ actions: [{ kind: "keep" }] });
      yield* TestClock.adjust("6 minutes");
      yield* Ref.set(made.fresh, true);
      yield* made.session.reported(THREAD, "The dashboard is open.");
      const read = yield* readBy(made);
      assert.include(read, "The dashboard is open.");
      if (read.includes(ASKED)) assert.include(read, NO);
      else assert.strictEqual(way, "many more words");
    }).pipe(Effect.scoped),
);

it.effect("tells the thread what bubbles took on from a late request, and not that none did", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    const { session, decide, says, events, launches } = made;
    const output = yield* lastResort(session);
    yield* session.hear({ ...said("refund order 1182"), id: "u1" });
    yield* decide({ actions: [{ kind: "start", goal: "Refund order 1182" }] });
    yield* Queue.take(launches);
    yield* says("u1", "refund order 1182 and email Sam");
    yield* Queue.offer(events, { kind: "undecided" });
    yield* TestClock.adjust("2 minutes");
    yield* says("u2", "what's the weather");
    yield* Queue.offer(events, { kind: "failed", reason: "slow" });
    const { text, sessionNote } = yield* Fiber.join(output);
    assert.include(text, "refund order 1182 and email Sam");
    assert.notInclude(text, "nothing");
    assert.include(sessionNote, "Refund order 1182");
  }).pipe(Effect.scoped),
);

it.effect("an answer from a turn that began before Stop asks nothing after it", () =>
  Effect.gen(function* () {
    const made = yield* thatAsked;
    const before = yield* Clock.currentTimeMillis;
    yield* made.session.stop;
    yield* Ref.set(made.free, false);
    yield* TestClock.adjust("1 second");
    assert.isFalse(yield* made.says("u2", "what's the weather"));
    yield* made.session.reported(PILL_THREAD, ASKED, before);
    yield* Ref.set(made.free, true);
    yield* made.says("u3", "yes please do");
    assert.notInclude(yield* readBy(made), "Kim");
  }).pipe(Effect.scoped),
);

it.effect("the first question after Stop says so, also while a decision holds the board", () =>
  Effect.gen(function* () {
    const judged = yield* Deferred.make<void>();
    const made = yield* makeSession("conflict", undefined, Deferred.await(judged));
    const bubbleId = yield* started(made.session, made.decide);
    yield* made.session.hear({ ...said("ask Kim instead"), id: "u2" });
    yield* made
      .decide({ actions: [{ kind: "steer", bubbleId, text: "Ask Kim" }] })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const stop = yield* made.session.stop.pipe(Effect.forkChild({ startImmediately: true }));
    yield* made.session.hear({ ...said("yes do that"), id: "u3" });
    assert.include((yield* made.packet)?.changed ?? [], STOPPED);
    yield* Deferred.succeed(judged, undefined);
    yield* Fiber.join(stop);
    yield* made.session.hear({ ...said("yes do that now"), id: "u3" });
    assert.notInclude((yield* made.packet)?.changed ?? [], STOPPED);
  }).pipe(Effect.scoped),
);

it.effect(
  "a request nobody could read is asked again when a correction cuts its question off",
  () =>
    Effect.gen(function* () {
      const made = yield* withPill;
      yield* made.says("u1", "summarize my email");
      yield* Queue.offer(made.events, { kind: "undecided" });
      yield* TestClock.adjust("1 minute");
      yield* made.says("u2", "open the calendar");
      yield* made.says("u3", "no open the map");
      assert.include(yield* readBy(made), "summarize my email");
      yield* made.decide({ actions: [{ kind: "keep" }] });
      yield* made.says("u4", "and the weather");
      assert.notInclude(yield* readBy(made), "summarize my email");
    }).pipe(Effect.scoped),
);

it.effect("a request that went from the session to the thread is told once", () =>
  Effect.gen(function* () {
    const made = yield* thatAsked;
    yield* made.says("u2", "check Stripe");
    yield* made.fails;
    yield* Ref.set(made.fresh, true);
    yield* made.says("u3", "open the map");
    assert.lengthOf((yield* readBy(made)).split("check Stripe"), 2);
  }).pipe(Effect.scoped),
);

it.effect("says so when the thread gets a request that nobody could read hours ago", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    const { session, says, events } = made;
    const output = yield* lastResort(session);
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

/** What the session tells the thread about a request that goes there. */
const noteFor = (made: Effect.Success<typeof onThread>, id: string, text: string) =>
  Effect.map(
    made.pill.passOn(made.utterance(id, text)),
    (event) => ("sessionNote" in event && event.sessionNote) || "",
  );

it.effect("the thread learns of Stop with the user's next message, in each version of it", () =>
  Effect.gen(function* () {
    const made = yield* thatAsked;
    assert.notInclude(yield* noteFor(made, "u1", "mail the notes to Kim"), "pressed Stop");
    yield* made.session.stop;
    assert.include(yield* noteFor(made, "u2", "yes"), "pressed Stop");
    // The finished request replaces its draft.
    assert.include(yield* noteFor(made, "u2", "yes please"), "pressed Stop");
    assert.notInclude(yield* noteFor(made, "u3", "and Sam"), "pressed Stop");
    yield* made.session.stop;
    const typed = yield* made.pill.passOn({ kind: "prompt", text: "yes", generation: 3 });
    assert.include("sessionNote" in typed ? typed.sessionNote : "", "pressed Stop");
    assert.notInclude(yield* noteFor(made, "u4", "and Sam"), "pressed Stop");
  }).pipe(Effect.scoped),
);

it.effect("a request nobody could decide on brings the thread the news of Stop", () =>
  Effect.gen(function* () {
    const made = yield* withPill;
    yield* made.session.stop;
    yield* made.says("u1", "yes send the notes");
    const output = yield* made.session.outputs.pipe(
      Stream.filter(({ kind }) => kind === "last-resort"),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Queue.offer(made.events, { kind: "failed", reason: "no model" });
    const last = Option.getOrUndefined(yield* Fiber.join(output));
    assert.include(last?.kind === "last-resort" ? last.sessionNote : "", "pressed Stop");
  }).pipe(Effect.scoped),
);
