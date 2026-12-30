import { assert, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import * as TandemObserver from "./TandemObserver.ts";
import { makeSession, said, THREAD } from "./TandemSession.testkit.ts";

/** What a leak would look like. */
const MARKER = "tell Alex the launch is off";
const SEND = { action: "send", what: MARKER, to: "Alex" } as const;
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type Events = Parameters<typeof TandemTelemetry.layerTest>[0];

/** A session that is watched, as the server's is. `settle` lets the watcher catch up. */
const watched = (events: Events) =>
  Effect.gen(function* () {
    const made = yield* makeSession("conflict");
    const session = yield* TandemObserver.observe(made.session);
    const settings = yield* ServerSettings.ServerSettingsService;
    const settle = TestClock.adjust("10 millis");
    const of = (event: string) =>
      events.filter((one) => one.event === event).map(({ properties }) => properties);
    return { ...made, session, settings, settle, of };
  });

const provideWatching = (events: Events) =>
  Effect.provide(
    Layer.merge(
      TandemTelemetry.layerTest(events),
      ServerSettings.layerTest({ enableDesktopControl: true, tandemLiveSession: true }),
    ),
  );

it.effect("records a session as it went, with none of its words", () => {
  const events: Events = [];
  return Effect.gen(function* () {
    const { session, decide, approvals, threadEvents, settle, of } = yield* watched(events);
    // The microphone is closed, so this belongs to no session.
    yield* session.listens("off");
    yield* session.listens("listening");
    yield* session.listens("listening");
    yield* settle;
    assert.lengthOf(of("tandem.session.started"), 1);

    yield* session.hear({ ...said(MARKER), quietMs: 0 });
    yield* TestClock.adjust("2 seconds");
    yield* session.hear({ ...said(`${MARKER} today`, true), quietMs: 500 });
    yield* TestClock.adjust("1 second");
    yield* decide({ actions: [{ kind: "start", goal: MARKER, status: MARKER }] });
    yield* settle;
    const [started] = of("tandem.bubble.started");
    assert.strictEqual(started?.["bubble"], "b1");
    // From the last voice, half a second before its words came; the kit adds one for each `hear`.
    assert.strictEqual(started?.["sinceSpeechMs"], 1_501);

    yield* decide({ actions: [{ kind: "steer", bubbleId: "b1", text: `${MARKER} now` }] });
    yield* decide({ actions: [{ kind: "approve", bubbleId: "b1", ...SEND }] });
    yield* settle;
    const step = {
      threadId: THREAD,
      action: "send",
      tool: MARKER,
      input: { text: MARKER },
    } as const;
    assert.strictEqual(yield* approvals.check(step), "refused");
    yield* TestClock.adjust("3 seconds");
    yield* session.hear({ ...said("yes", true), id: "u2" });
    yield* decide({
      actions: [{ kind: "approved", bubbleId: "b1", via: "spoken-yes", words: "yes" }],
    });
    yield* settle;
    assert.strictEqual(yield* approvals.check(step), "approved");
    assert.deepStrictEqual(
      of("tandem.approval").map(({ outcome, via }) => [outcome, via]),
      [
        ["asked", undefined],
        ["given", "spoken-yes"],
      ],
    );
    assert.isAtLeast(Number(of("tandem.approval")[1]?.["waitMs"]), 3_000);
    assert.deepStrictEqual(
      of("tandem.step.checked").map(({ verdict }) => verdict),
      ["refused", "approved"],
    );
    yield* Queue.offer(threadEvents, {
      kind: "run",
      threadId: THREAD,
      runId: RunId.make("run-1"),
      status: "completed",
    });
    yield* settle;
    // Leaving the board after it finished is no second end.
    yield* session.pop("b1");

    // Another request asks for nothing yet and goes away, and one joins the next.
    yield* decide({ actions: [{ kind: "start", goal: `${MARKER} two` }] });
    yield* settle;
    yield* session.pop("b2");
    yield* decide({
      actions: [
        { kind: "start", goal: `${MARKER} three` },
        { kind: "start", goal: `${MARKER} four` },
      ],
    });
    yield* settle;
    yield* decide({ actions: [{ kind: "merge", from: "b3", into: "b4" }] });
    yield* settle;
    yield* session.stop;
    yield* settle;
    assert.deepStrictEqual(
      of("tandem.bubble.ended").map(({ bubble, outcome }) => [bubble, outcome]),
      [
        ["b1", "done"],
        ["b2", "popped"],
        ["b3", "merged"],
        ["b4", "stopped"],
      ],
    );
    assert.deepInclude(of("tandem.bubble.ended")[0], { corrections: 1, asked: 1 });

    yield* session.listens("off");
    yield* session.listens("off");
    const [ended, ...more] = of("tandem.session.ended");
    assert.lengthOf(more, 0);
    assert.deepInclude(ended, {
      session: started?.["session"],
      reason: "closed",
      utterances: 2,
      speechMs: 1_501,
      bubbles: 4,
      popped: 1,
      corrections: 1,
      handedToThread: 0,
    });
    assert.notInclude(encode(events), "Alex");
    assert.notInclude(encode(events), "the launch is");
  }).pipe(Effect.scoped, provideWatching(events));
});

it.effect("tells how a session ended when nobody closed the microphone", () => {
  const events: Events = [];
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { session, settings, settle, of } = yield* watched(events).pipe(Scope.provide(scope));
    const reasons = () => of("tandem.session.ended").map(({ reason }) => reason);
    yield* session.listens("listening");
    yield* session.call!.gone;
    assert.deepStrictEqual(reasons(), ["helper-exited"]);

    yield* session.listens("listening");
    yield* settings.updateSettings({ tandemLiveSession: false });
    yield* settle;
    assert.deepStrictEqual(reasons().slice(1), ["turned-off"]);
    yield* settings.updateSettings({ tandemLiveSession: true });

    yield* session.listens("listening");
    yield* Scope.close(scope, Exit.void);
    assert.deepStrictEqual(reasons().slice(2), ["shutdown"]);
  }).pipe(provideWatching(events));
});

it.effect("counts the requests that the thread had to take", () => {
  const events: Events = [];
  return Effect.gen(function* () {
    const made = yield* watched(events);
    const { session, settle, of } = made;
    yield* session.listens("listening");
    yield* session.hear(said("open the dashboard", true));
    yield* Queue.offer(made.events, { kind: "failed", reason: "slow" });
    yield* settle;
    // The helper sends one again until it hears back.
    for (const _ of [1, 2]) {
      assert.isFalse(yield* session.hear({ ...said("and the calendar", true), id: "u2" }));
    }
    yield* session.listens("off");
    assert.lengthOf(of("tandem.path.changed"), 1);
    assert.deepInclude(of("tandem.path.changed")[0], { from: "fallback", to: "thread" });
    assert.deepInclude(of("tandem.session.ended")[0], { handedToThread: 2, pathChanges: 1 });
  }).pipe(Effect.scoped, provideWatching(events));
});
