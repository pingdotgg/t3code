import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TandemCallGrant,
  TandemCallRefusal,
  TandemCallServerFrame,
} from "@t3tools/contracts/tandemCall";
import type { TandemAction } from "@t3tools/contracts/tandemSession";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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

const granted = (callId: string): TandemCallGrant => ({
  granted: true,
  callId,
  endpoint: "wss://trusphere.example/connect",
  token: "one-time",
  expiresAt: "2026-12-30T20:01:00.000Z",
});
const refused = (reason: TandemCallRefusal): TandemCallGrant => ({ granted: false, reason });

/** A session with a real call source; the test plays TruSphere, the Mac helper and every model. */
const makeSession = Effect.gen(function* () {
  const decider = yield* Deferred.make<(answer: Answer) => Effect.Effect<void>>();
  const grants = yield* Queue.unbounded<TandemCallGrant>();
  const grantsAsked = yield* Queue.unbounded<void>();
  const reads = yield* Queue.unbounded<string>();
  const launched = yield* Queue.unbounded<string>();
  const sent = yield* Queue.unbounded<string>();
  const judged = yield* Queue.unbounded<string>();
  const verdict = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const fallbackSays = yield* Queue.unbounded<SourceEvent>();
  const accountIs = yield* Deferred.make<(bound: boolean) => Effect.Effect<void>>();
  const session = yield* TandemSession.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ enableDesktopControl: true, tandemLiveSession: true }),
        Layer.succeed(TandemBubbles.TandemBubbles, {
          launch: ({ goal }) =>
            Queue.offer(launched, goal).pipe(Effect.as(ThreadId.make(`thread:${goal}`))),
          send: ({ text }) => Queue.offer(sent, text).pipe(Effect.asVoid),
          interrupt: () => Effect.void,
          end: () => Effect.void,
          events: Stream.never,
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
                      Queue.offer(
                        reads,
                        `${packet.elsewhere ?? ""}|${packet.settled}|${packet.tentative}`,
                      ),
                    ),
                    Effect.asVoid,
                  ),
                stop: Effect.void,
                events: Stream.fromQueue(fallbackSays),
              }),
            ),
        }),
        Layer.effect(TandemCallSource.TandemCall, TandemCallSource.make).pipe(
          Layer.provide(
            Layer.succeed(TandemCallClient.TandemCallClient, {
              grant: Queue.offer(grantsAsked, undefined).pipe(Effect.andThen(Queue.take(grants))),
              onAccountChange: (listener) =>
                Deferred.succeed(accountIs, listener).pipe(Effect.asVoid),
            }),
          ),
        ),
        Layer.succeed(DecisionEngine.DecisionEngine, {
          decide: ({ state }) =>
            Queue.offer(judged, typeof state === "string" ? state : String(state["newWords"])).pipe(
              Effect.andThen(Effect.flatten(Ref.get(verdict))),
              Effect.as({
                answers: { conflict: { type: "choice" as const, choice: "conflict" } },
                requestMs: 1,
                totalMs: 1,
              }),
            ),
        }),
        Layer.succeed(TandemSessionLog.TandemSessionLog, { append: () => Effect.void }),
      ),
    ),
  );
  const call = session.call!;
  const lines = yield* Queue.unbounded<TandemCallSource.CallLine>();
  yield* call.lines.pipe(
    Stream.runForEach((line) => Queue.offer(lines, line)),
    Effect.forkScoped,
  );
  /** The next line for the helper that has `key`. */
  const line = Effect.fnUntraced(function* (key: string) {
    while (true) {
      const next = yield* Queue.take(lines);
      if (key in next) return next;
    }
  });
  const frame = (callId: string, value: TandemCallServerFrame) =>
    call.take({ callId, frame: value });
  return {
    session,
    call,
    grants,
    grantsAsked,
    reads,
    launched,
    sent,
    judged,
    verdict,
    line,
    frame,
    fallback: yield* Deferred.await(decider),
    fallbackSays,
    accountIs: (bound: boolean) =>
      Effect.flatMap(Deferred.await(accountIs), (change) => change(bound)),
    /** The call hears `text` as one utterance. */
    hears: (
      callId: string,
      rev: number,
      text: string,
      { utterance = 1, final = false, settled = 0 } = {},
    ) =>
      session.hear({
        id: `${callId}:${utterance}`,
        text,
        final,
        typed: false,
        call: { callId, rev, settled, audioMs: rev * 100 },
      }),
    decides: (callId: string, id: string, rev: number, ...actions: ReadonlyArray<TandemAction>) =>
      frame(callId, {
        type: "decision",
        decision: { id, heard: { rev, settled: 0, tentative: true, audioMs: rev * 100 }, actions },
      }),
    /** The microphone goes on and the call takes it. */
    joins: Effect.fnUntraced(function* (callId: string) {
      yield* Queue.offer(grants, granted(callId));
      yield* call.take({ state: "wanted" });
      yield* line("connect");
      yield* call.take({ callId, state: "idle" });
      const hello = yield* line("hello");
      yield* call.take({ callId, state: "live" });
      return hello;
    }),
  };
});

const start = (goal: string): TandemAction => ({ kind: "start", goal });
const none = <A>(queue: Queue.Dequeue<A>, before = 0) =>
  Effect.gen(function* () {
    yield* Effect.yieldNow;
    assert.strictEqual(yield* Queue.size(queue), before);
  });

it.effect("gives the call the microphone only once the fallback has decided on what it heard", () =>
  Effect.gen(function* () {
    const { session, call, grants, line, fallback } = yield* makeSession;
    yield* Queue.offer(grants, granted("c1"));
    yield* call.take({ state: "wanted" });
    assert.deepStrictEqual(yield* line("connect"), {
      connect: { callId: "c1", endpoint: "wss://trusphere.example/connect", token: "one-time" },
    });
    yield* session.hear({ id: "u1", text: "open the dashboard", final: true, typed: false });
    yield* call.take({ callId: "c1", state: "idle" });
    assert.deepStrictEqual(yield* line("stay"), { callId: "c1", stay: true });
    yield* fallback({ actions: [start("Open the dashboard")] });
    const hello = yield* line("hello");
    assert.isTrue("hello" in hello && hello.hello.type === "hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return;
    assert.deepStrictEqual(
      hello.hello.bubbles.map(({ goal }) => goal),
      ["Open the dashboard"],
    );
    assert.strictEqual(hello.hello.recent, "open the dashboard");
    assert.strictEqual((yield* session.board).path, "fallback");
    yield* call.take({ callId: "c1", state: "live" });
    assert.strictEqual((yield* session.board).path, "call");
  }).pipe(Effect.scoped),
);

it.effect("offers the call the microphone again when the fallback will decide nothing", () =>
  Effect.gen(function* () {
    const ways = {
      stopped: ({ session }) => session.stop,
      failed: ({ fallbackSays }) => Queue.offer(fallbackSays, { kind: "failed", reason: "slow" }),
      unreadable: ({ fallbackSays }) => Queue.offer(fallbackSays, { kind: "undecided" }),
    } satisfies Record<
      string,
      (made: Effect.Success<typeof makeSession>) => Effect.Effect<unknown>
    >;
    for (const [callId, happens] of Object.entries(ways)) {
      yield* Effect.gen(function* () {
        const made = yield* makeSession;
        yield* made.session.hear({ id: "typed:1", text: "open Mail", final: true, typed: true });
        yield* Queue.offer(made.grants, granted(callId));
        yield* made.call.take({ state: "wanted" });
        yield* made.line("connect");
        yield* made.call.take({ callId, state: "idle" });
        yield* made.line("stay");
        yield* happens(made);
        yield* made.line("hello");
      }).pipe(Effect.scoped);
    }
  }),
);

it.effect("keeps every word, and acts on none twice, when the call drops in mid-sentence", () =>
  Effect.gen(function* () {
    const { session, call, reads, launched, joins, hears, decides, fallback } = yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 1, "check the Stripe payments", { settled: 2 });
    yield* decides("c1", "d1", 1, start("Check Stripe payments"));
    assert.strictEqual(yield* Queue.take(launched), "Check Stripe payments");
    yield* hears("c1", 2, "check the Stripe payments and email", { settled: 4 });
    yield* none(reads);

    yield* call.take({ callId: "c1", state: "ended", reason: "dropped" });
    assert.strictEqual((yield* session.board).path, "fallback");
    assert.strictEqual(yield* Queue.take(reads), "check the Stripe payments||and email");
    // It left the call before the drop, and the fallback has its words now.
    yield* decides("c1", "d2", 2, start("Email somebody"));
    // The Mac goes on with the same utterance.
    yield* session.hear({
      id: "c1:1",
      text: "check the stripe payments and email Sam",
      final: true,
      typed: false,
    });
    assert.strictEqual(yield* Queue.take(reads), "check the stripe payments|and email Sam|");
    yield* fallback({ actions: [start("Email Sam")] });
    assert.strictEqual(yield* Queue.take(launched), "Email Sam");
    yield* none(launched);
    assert.deepStrictEqual(
      (yield* session.board).bubbles.map(({ goal }) => goal),
      ["Check Stripe payments", "Email Sam"],
    );
  }).pipe(Effect.scoped),
);

it.effect("follows the newer decision when a rewritten word overtakes an action", () =>
  Effect.gen(function* () {
    const { frame, sent, launched, judged, joins, hears, decides, session } = yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 1, "message Sam Rivers");
    yield* decides("c1", "d1", 1, start("Message Sam Rivers"));
    yield* Queue.take(launched);
    yield* hears("c1", 2, "message Sam Rivers no Sam River");
    yield* frame("c1", {
      type: "action",
      decisionId: "d2",
      kind: "steer",
      bubbleId: "b1",
      heard: { rev: 2, settled: 0, tentative: true, audioMs: 200 },
    });
    // Judged before the correction is written, but nothing is sent on the action alone.
    assert.strictEqual(yield* Queue.take(judged), "message Sam Rivers no Sam River");
    yield* none(sent);
    yield* hears("c1", 3, "message Sam Rivers no Sam Rivera");
    const text = "Sam Rivera, not Sam Rivers";
    yield* decides("c1", "d3", 3, { kind: "steer", bubbleId: "b1", text });
    assert.include(yield* Queue.take(sent), text);
    yield* none(sent);
    assert.strictEqual((yield* session.board).bubbles[0]?.goal, text);
  }).pipe(Effect.scoped),
);

it.effect("leaves a correction to the fallback when the call drops while it is judged", () =>
  Effect.gen(function* () {
    const { call, reads, sent, launched, judged, verdict, joins, hears, decides } =
      yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 1, "message Sam");
    yield* decides("c1", "d1", 1, start("Message Sam"));
    yield* Queue.take(launched);
    const decided = yield* Deferred.make<void>();
    yield* Ref.set(verdict, Deferred.await(decided));
    yield* hears("c1", 2, "message Sam no Alex");
    yield* decides("c1", "d2", 2, { kind: "steer", bubbleId: "b1", text: "Alex, not Sam" });
    yield* Queue.take(judged);
    const dropped = yield* call
      .take({ callId: "c1", state: "ended", reason: "dropped" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(decided, undefined);
    yield* Fiber.join(dropped);
    assert.strictEqual(yield* Queue.take(reads), "message Sam||no Alex");
    yield* none(sent);
  }).pipe(Effect.scoped),
);

it.effect(
  "asks again later when the cluster is busy or offline, and speech goes on meanwhile",
  () =>
    Effect.gen(function* () {
      const { session, call, grants, grantsAsked, reads, line } = yield* makeSession;
      yield* Queue.offer(grants, refused("busy"));
      yield* call.take({ state: "wanted" });
      yield* Queue.take(grantsAsked);
      yield* session.hear({ id: "u1", text: "open the dashboard", final: false, typed: false });
      assert.strictEqual(yield* Queue.take(reads), "||open the dashboard");
      assert.strictEqual((yield* session.board).path, "fallback");
      yield* Queue.offer(grants, refused("offline"));
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(grantsAsked);
      yield* Queue.offer(grants, granted("c1"));
      yield* TestClock.adjust("30 seconds");
      yield* line("connect");
    }).pipe(Effect.scoped),
);

it.effect("waits longer each time a call goes live and drops again", () =>
  Effect.gen(function* () {
    const { call, grants, grantsAsked, line } = yield* makeSession;
    for (let n = 1; n <= 9; n += 1) yield* Queue.offer(grants, granted(`c${n}`));
    const drops = Effect.fnUntraced(function* (callId: string) {
      yield* line("connect");
      yield* call.take({ callId, state: "live" });
      yield* call.take({ callId, state: "ended", reason: "dropped" });
    });
    yield* call.take({ state: "wanted" });
    yield* drops("c1");
    // One drop is an accident, and the next call may be fine.
    yield* drops("c2");
    yield* none(grantsAsked, 2);
    yield* TestClock.adjust("4 seconds");
    yield* drops("c3");
    yield* TestClock.adjust("4 seconds");
    yield* none(grantsAsked, 3);
    yield* TestClock.adjust("4 seconds");
    yield* line("connect");
    yield* call.take({ callId: "c4", state: "live" });
    // This one lasted, so its drop is an accident again.
    yield* TestClock.adjust("1 minute");
    yield* call.take({ callId: "c4", state: "ended", reason: "dropped" });
    yield* line("connect");
  }).pipe(Effect.scoped),
);

it.effect("asks again at once after the first drop, however often it was refused before", () =>
  Effect.gen(function* () {
    const { call, grants, grantsAsked, line } = yield* makeSession;
    yield* call.take({ state: "wanted" });
    for (let n = 1; n <= 6; n += 1) {
      yield* Queue.take(grantsAsked);
      yield* Queue.offer(grants, refused("busy"));
      yield* Effect.yieldNow;
      yield* TestClock.adjust("30 seconds");
    }
    yield* Queue.offer(grants, granted("c1"));
    yield* Queue.offer(grants, granted("c2"));
    yield* line("connect");
    yield* call.take({ callId: "c1", state: "live" });
    yield* call.take({ callId: "c1", state: "ended", reason: "dropped" });
    yield* line("connect");
  }).pipe(Effect.scoped),
);

it.effect("holds no call for a helper that ended while it was asked for", () =>
  Effect.gen(function* () {
    const { call, grants, grantsAsked, line } = yield* makeSession;
    yield* call.take({ state: "wanted" });
    yield* Queue.take(grantsAsked);
    yield* call.gone;
    yield* Queue.offer(grants, granted("nobody's"));
    yield* none(grants);
    yield* Effect.yieldNow;
    // The next helper's microphone.
    yield* Queue.offer(grants, granted("c1"));
    yield* call.take({ state: "wanted" });
    const connect = yield* line("connect");
    assert.strictEqual("connect" in connect ? connect.connect.callId : undefined, "c1");
  }).pipe(Effect.scoped),
);

it.effect("asks at once when the account is back before the last call is wound up", () =>
  Effect.gen(function* () {
    const { grants, grantsAsked, launched, judged, verdict, joins, hears, decides, accountIs } =
      yield* makeSession;
    yield* accountIs(true);
    yield* joins("c1");
    yield* Queue.take(grantsAsked);
    yield* hears("c1", 1, "message Sam");
    yield* decides("c1", "d1", 1, start("Message Sam"));
    yield* Queue.take(launched);
    const decided = yield* Deferred.make<void>();
    yield* Ref.set(verdict, Deferred.await(decided));
    yield* hears("c1", 2, "message Sam no Alex");
    yield* decides("c1", "d2", 2, { kind: "steer", bubbleId: "b1", text: "Alex, not Sam" });
    yield* Queue.take(judged);
    yield* accountIs(false);
    yield* accountIs(true);
    yield* Deferred.succeed(decided, undefined);
    yield* Queue.offer(grants, granted("c2"));
    yield* Queue.take(grantsAsked);
  }).pipe(Effect.scoped),
);

it.effect("ends the call as the account changes, and uses no grant from before", () =>
  Effect.gen(function* () {
    const { session, call, grants, grantsAsked, reads, line, joins, hears, accountIs } =
      yield* makeSession;
    yield* joins("c1");
    yield* Queue.take(grantsAsked);
    yield* hears("c1", 1, "open the dashboard");
    // A renewal for the same account.
    yield* accountIs(true);
    assert.strictEqual((yield* session.board).path, "call");
    yield* accountIs(false);
    assert.deepStrictEqual(yield* line("close"), { callId: "c1", close: true });
    assert.strictEqual(yield* Queue.take(reads), "||open the dashboard");

    // Asked for while nobody knows whose account it is.
    yield* TestClock.adjust("30 seconds");
    yield* Queue.take(grantsAsked);
    yield* accountIs(true);
    yield* Queue.offer(grants, granted("old"));
    yield* Queue.take(grantsAsked);
    yield* Queue.offer(grants, granted("new"));
    const connect = yield* line("connect");
    assert.strictEqual("connect" in connect ? connect.connect.callId : undefined, "new");
    yield* call.take({ callId: "new", state: "idle" });
  }).pipe(Effect.scoped),
);

it.effect("has the helper forget what it heard under another account, also between two calls", () =>
  Effect.gen(function* () {
    const { call, grantsAsked, line, accountIs } = yield* makeSession;
    yield* accountIs(true);
    yield* line("accountChanged");
    yield* call.take({ state: "wanted" });
    yield* Queue.take(grantsAsked);
    yield* accountIs(false);
    yield* line("accountChanged");
    yield* accountIs(true);
    yield* line("accountChanged");
  }).pipe(Effect.scoped),
);

it.effect("tells a new call nothing that was said under another account", () =>
  Effect.gen(function* () {
    const { session, call, reads, line, fallback, joins, hears, decides, accountIs, grants } =
      yield* makeSession;
    const recent = (hello: TandemCallSource.CallLine) =>
      "hello" in hello && hello.hello.type === "hello" ? hello.hello.recent : undefined;
    const says = (id: string, text: string, final = true) =>
      session.hear({ id, text, final, typed: false });
    yield* accountIs(true);
    yield* joins("c1");
    yield* hears("c1", 1, "check the Stripe payments", { final: true, settled: 4 });
    yield* decides("c1", "d1", 1, start("Check Stripe payments"));
    yield* session.boards.pipe(
      Stream.filter(({ bubbles }) => bubbles.length === 1),
      Stream.runHead,
    );
    yield* hears("c1", 2, "and email", { utterance: 2 });
    yield* accountIs(false);
    // The fallback still gets all of it for what the call left undecided.
    assert.strictEqual(yield* Queue.take(reads), "check the Stripe payments||and email");
    yield* accountIs(true);
    // Said partly before the change, so none of it is for the new account's call.
    yield* says("c1:2", "and email Sam");
    yield* fallback({ actions: [start("Email Sam")] });
    yield* Queue.offer(grants, granted("c2"));
    yield* line("connect");
    yield* call.take({ callId: "c2", state: "idle" });
    const hello = yield* line("hello");
    assert.isUndefined(recent(hello));
    assert.isTrue("hello" in hello && hello.hello.type === "hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return;
    assert.deepStrictEqual(
      hello.hello.bubbles.map(({ goal }) => goal),
      ["Check Stripe payments", "Email Sam"],
    );

    yield* call.take({ callId: "c2", state: "ended", reason: "dropped" });
    yield* says("u3", "open the dashboard");
    yield* fallback({ actions: [start("Open the dashboard")] });
    yield* Queue.offer(grants, granted("c3"));
    yield* line("connect");
    yield* call.take({ callId: "c3", state: "idle" });
    assert.strictEqual(recent(yield* line("hello")), "open the dashboard");
  }).pipe(Effect.scoped),
);

it.effect("words and a screen from before an account change stay out of the new call's hello", () =>
  Effect.gen(function* () {
    const { session, call, reads, line, fallback, joins, hears, accountIs, grants } =
      yield* makeSession;
    const hello = Effect.fnUntraced(function* (callId: string) {
      yield* Queue.offer(grants, granted(callId));
      yield* line("connect");
      yield* call.take({ callId, state: "idle" });
      const said = yield* line("hello");
      assert.isTrue("hello" in said && said.hello.type === "hello");
      if (!("hello" in said) || said.hello.type !== "hello") return undefined;
      return { recent: said.hello.recent, screen: said.hello.screen };
    });
    yield* accountIs(true);
    yield* session.screen(Effect.succeed("Mail"));
    yield* joins("c1");
    yield* hears("c1", 1, "don't open the bank's page");
    const seen = yield* Deferred.make<string>();
    const looking = yield* Effect.forkChild(session.screen(Deferred.await(seen)));
    yield* Effect.yieldNow;
    yield* accountIs(false);
    yield* Queue.take(reads);
    yield* accountIs(true);
    // Said before the change and heard after it, when the call's audio is heard again.
    yield* session.hear({
      id: "pc:1",
      text: "email Sam",
      final: true,
      typed: false,
      otherAccount: true,
    });
    assert.include(yield* Queue.take(reads), "email Sam");
    // Fewer words than it had, so the ones that follow take their places.
    yield* session.hear({ id: "c1:1", text: "don't", final: true, typed: false });
    yield* session.hear({ id: "pc:2", text: "open the dashboard", final: true, typed: false });
    yield* fallback({ actions: [start("Email Sam")] });
    yield* Deferred.succeed(seen, "Bank");
    yield* Fiber.join(looking);
    assert.deepStrictEqual(yield* hello("c2"), {
      recent: "open the dashboard",
      screen: undefined,
    });

    // The same screen again is news to this account's call.
    yield* session.screen(Effect.succeed("Bank"));
    assert.deepStrictEqual(yield* line("frame"), {
      callId: "c2",
      frame: { type: "screen", summary: "Bank" },
    });
    yield* call.take({ callId: "c2", state: "ended", reason: "dropped" });
    assert.deepStrictEqual(yield* hello("c3"), { recent: "open the dashboard", screen: "Bank" });
  }).pipe(Effect.scoped),
);

it.effect("asks for a call again as soon as an account is there", () =>
  Effect.gen(function* () {
    const { call, grants, grantsAsked, line, accountIs } = yield* makeSession;
    yield* Queue.offer(grants, refused("signed-out"));
    yield* call.take({ state: "wanted" });
    yield* Queue.take(grantsAsked);
    yield* Queue.offer(grants, granted("c1"));
    yield* accountIs(true);
    yield* line("connect");
  }).pipe(Effect.scoped),
);

it.effect("takes no version of the words older than the one it has", () =>
  Effect.gen(function* () {
    const { session, call, reads, sent, launched, joins, hears, decides } = yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 10, "message Sam Rivera", { final: true, settled: 3 });
    yield* hears("c1", 14, "message Sam Rivers", { final: true, settled: 3 });
    yield* decides("c1", "d1", 14, start("Message Sam Rivers"));
    assert.strictEqual(yield* Queue.take(launched), "Message Sam Rivers");
    yield* hears("c1", 15, "and email Sam", { utterance: 2 });
    // The helper sends again whatever it was not told arrived.
    yield* hears("c1", 10, "message Sam Rivera", { final: true, settled: 3 });
    yield* hears("c1", 14, "message Sam Rivers", { final: true, settled: 3 });
    yield* decides("c1", "d2", 14, { kind: "keep" });
    yield* call.take({ callId: "c1", state: "ended", reason: "dropped" });
    assert.strictEqual(yield* Queue.take(reads), "message Sam Rivers||and email Sam");
    yield* none(sent);

    // The Mac counts its own versions of the same utterance from the start.
    const onMac = (rev: number, text: string) =>
      session.hear({ id: "c1:2", text, final: true, typed: false, rev });
    yield* onMac(1, "and email Sam Rivera");
    yield* onMac(2, "and email Sam Rivers");
    yield* onMac(1, "and email Sam Rivera");
    assert.deepStrictEqual(yield* Queue.takeAll(reads), [
      "message Sam Rivers|and email Sam Rivera|",
      "message Sam Rivers|and email Sam Rivers|",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("asks for a call when the microphone opens, not when the pill does", () =>
  Effect.gen(function* () {
    const { session, grantsAsked } = yield* makeSession;
    const pill = yield* TandemSessionPill.make({
      show: () => Effect.void,
      reply: () => Effect.void,
      listen: Effect.succeed,
      mood: () => Effect.void,
      screen: Effect.undefined,
      watch: Effect.void,
      reached: () => Effect.void,
      toThread: () => Effect.void,
      call: { send: () => Effect.void, gone: Stream.never },
    }).pipe(Effect.provideService(TandemSession.TandemSession, session));
    yield* pill!.take({ kind: "opened" });
    yield* none(grantsAsked);
    yield* pill!.take({ kind: "call", said: { state: "wanted" } });
    yield* Queue.take(grantsAsked);
    assert.strictEqual((yield* session.board).path, "fallback");
  }).pipe(Effect.scoped),
);

it.effect("goes to the fallback when the call hears words and decides nothing", () =>
  Effect.gen(function* () {
    const { session, reads, line, joins, hears } = yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 1, "open the dashboard");
    yield* TestClock.adjust("20 seconds");
    assert.deepStrictEqual(yield* line("close"), { callId: "c1", close: true });
    assert.strictEqual(yield* Queue.take(reads), "||open the dashboard");
    assert.strictEqual((yield* session.board).path, "fallback");
    // Still on its way when the call was given up.
    yield* hears("c1", 2, "open the dashboard for March");
    assert.strictEqual(yield* Queue.take(reads), "||open the dashboard for March");
  }).pipe(Effect.scoped),
);

it.effect("wakes on the call's word, and hears what follows", () =>
  Effect.gen(function* () {
    const { session, frame, launched, joins, hears, decides } = yield* makeSession;
    const wake = yield* session.outputs.pipe(
      Stream.filter((output) => output.kind === "listen" && output.state === "listening"),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* joins("c1");
    yield* hears("c1", 1, "go to sleep");
    yield* decides("c1", "d1", 1, { kind: "listen", state: "sleeping" });
    yield* session.boards.pipe(
      Stream.filter(({ listening }) => listening === "sleeping"),
      Stream.runHead,
    );
    yield* hears("c1", 2, "tell mom I'll call later", { utterance: 2 });
    yield* frame("c1", { type: "wake" });
    assert.strictEqual((yield* session.board).listening, "listening");
    yield* hears("c1", 3, "Tandem open the report", { utterance: 3 });
    yield* decides("c1", "d2", 3, start("Open the report"));
    assert.strictEqual(yield* Queue.take(launched), "Open the report");
    yield* Effect.yieldNow;
    assert.isTrue(wake.pollUnsafe() !== undefined);
  }).pipe(Effect.scoped),
);

it.effect(
  "tells the call about the board and its own voice, and the fallback only typed words",
  () =>
    Effect.gen(function* () {
      const { session, line, reads, launched, joins, hears, decides } = yield* makeSession;
      yield* joins("c1");
      yield* hears("c1", 1, "check Stripe");
      yield* session.hear({ id: "typed:1", text: "and mail Sam", final: true, typed: true });
      assert.strictEqual(yield* Queue.take(reads), "check Stripe|and mail Sam|");
      yield* decides("c1", "d1", 1, start("Check Stripe"));
      yield* Queue.take(launched);
      const board = yield* line("frame");
      assert.deepStrictEqual(board, {
        callId: "c1",
        frame: {
          type: "board",
          changed: [{ id: "b1", goal: "Check Stripe", state: "preparing" }],
          removed: [],
        },
      });
      yield* session.boards.pipe(
        Stream.filter(({ bubbles }) => bubbles[0]?.threadId != null),
        Stream.runHead,
      );
      yield* session.reported(ThreadId.make("thread:Check Stripe"), "Two are incomplete.");
      const frames = [yield* line("frame"), yield* line("frame")];
      assert.deepStrictEqual(
        frames.map((one) => ("frame" in one ? one.frame.type : undefined)),
        ["board", "report"],
      );
      yield* session.told("Two are incomplete.", true);
      assert.deepStrictEqual(yield* line("frame"), {
        callId: "c1",
        frame: { type: "spoke", text: "Two are incomplete." },
      });
    }).pipe(Effect.scoped),
);

it.effect("acts on nothing said before Stop, on either path", () =>
  Effect.gen(function* () {
    const { session, call, reads, launched, joins, hears, decides } = yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 1, "open the dashboard");
    yield* session.stop;
    yield* decides("c1", "d1", 1, start("Open the dashboard"));
    yield* call.take({ callId: "c1", state: "ended", reason: "dropped" });
    yield* none(launched);
    yield* none(reads);
    assert.isTrue(Option.isNone(yield* Queue.poll(launched)));
  }).pipe(Effect.scoped),
);
