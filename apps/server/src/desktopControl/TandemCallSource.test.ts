import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TandemCallClientFrame,
  TandemCallGrant,
  TandemCallRefusal,
  TandemCallServerFrame,
} from "@t3tools/contracts/tandemCall";
import type { TandemAction } from "@t3tools/contracts/tandemSession";
import * as Clock from "effect/Clock";
import { TextGenerationError } from "@t3tools/contracts/git";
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
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import * as TandemApprovals from "./TandemApprovals.ts";
import * as TandemBubbles from "./TandemBubbles.ts";
import * as TandemCallClient from "./TandemCallClient.ts";
import * as TandemCallSource from "./TandemCallSource.ts";
import type { Answer, SourceEvent } from "./TandemDecisionSource.ts";
import * as TandemFallbackSource from "./TandemFallbackSource.ts";
import * as TandemQueue from "./TandemQueue.ts";
import * as TandemRules from "./TandemRules.ts";
import type * as TandemReading from "./TandemReading.ts";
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
const layerSettings = ServerSettings.layerTest({
  enableDesktopControl: true,
  tandemLiveSession: true,
});

const makeSession = Effect.gen(function* () {
  const decider = yield* Deferred.make<(answer: Answer) => Effect.Effect<void>>();
  const grants = yield* Queue.unbounded<TandemCallGrant>();
  const grantsAsked = yield* Queue.unbounded<void>();
  const reads = yield* Queue.unbounded<string>();
  const news = yield* Queue.unbounded<string>();
  const launched = yield* Queue.unbounded<string>();
  const sent = yield* Queue.unbounded<string>();
  const judged = yield* Queue.unbounded<string>();
  const threadEvents = yield* Queue.unbounded<TandemBubbles.BubbleEvent>();
  const verdict = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  /** What a model is asked about a yes from the call, and what it says. */
  const meantAsked = yield* Queue.unbounded<string>();
  const meant = yield* Ref.make<Effect.Effect<string, TextGenerationError>>(
    Effect.succeed("The step, told to Tandem.\nyes"),
  );
  const approvals = yield* TandemApprovals.TandemApprovals;
  const fallbackSays = yield* Queue.unbounded<SourceEvent>();
  const accountIs = yield* Deferred.make<(bound: boolean) => Effect.Effect<void>>();
  const made = yield* TandemSession.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        layerSettings,
        Layer.succeed(TandemBubbles.TandemBubbles, {
          warm: Effect.void,
          promote: () => Effect.void,
          isBubble: () => Effect.succeed(true),
          launch: ({ goal }) =>
            Queue.offer(launched, goal).pipe(Effect.as(ThreadId.make(`thread:${goal}`))),
          send: ({ text }) => Queue.offer(sent, text).pipe(Effect.asVoid),
          interrupt: () => Effect.succeed({ known: true, cancel: Effect.void }),
          end: () => Effect.void,
          events: Stream.fromQueue(threadEvents),
        }),
        Layer.succeed(TandemFallbackSource.TandemFallback, {
          chat: () =>
            Effect.succeed({
              ask: (text) =>
                Queue.offer(meantAsked, text).pipe(Effect.andThen(Effect.flatten(Ref.get(meant)))),
            }),
          open: (situation, decide) =>
            Deferred.succeed(decider, decide).pipe(
              Effect.as({
                path: "fallback" as const,
                warm: Effect.void,
                recovered: Effect.succeed(false),
                changed: () =>
                  situation(false).pipe(
                    Effect.flatMap(({ packet }) =>
                      Queue.offer(
                        reads,
                        `${packet.elsewhere ?? ""}|${packet.settled}|${packet.tentative}`,
                      ).pipe(Effect.andThen(Queue.offerAll(news, packet.changed))),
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
            Layer.mergeAll(
              layerSettings,
              Layer.succeed(TandemCallClient.TandemCallClient, {
                grant: Queue.offer(grantsAsked, undefined).pipe(Effect.andThen(Queue.take(grants))),
                onAccountChange: (listener) =>
                  Deferred.succeed(accountIs, listener).pipe(Effect.asVoid),
              }),
            ),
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
        Layer.succeed(TandemApprovals.TandemApprovals, approvals),
        TandemQueue.layer,
      ),
    ),
  );
  const call = made.call!;
  const session = {
    ...made,
    // No two things are said at the very same moment.
    hear: (words: TandemReading.Words) =>
      TestClock.adjust("1 milli").pipe(Effect.andThen(made.hear(words))),
  };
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
    approvals,
    call,
    grants,
    grantsAsked,
    reads,
    news,
    launched,
    sent,
    judged,
    threadEvents,
    verdict,
    meantAsked,
    meant,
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
      { utterance = 1, final = false, settled = 0, quietMs = 0 } = {},
    ) =>
      session.hear({
        id: `${callId}:${utterance}`,
        text,
        final,
        typed: false,
        quietMs,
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
}).pipe(Effect.provide(TandemApprovals.layer));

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

it.effect("gives the call the microphone as the pill's thread gets free, and what it said", () =>
  Effect.gen(function* () {
    const { session, call, grants, line, fallbackSays } = yield* makeSession;
    const pill = ThreadId.make("thread:pill");
    const free = yield* Ref.make(false);
    yield* session.joined!({ isFree: Ref.get(free), id: Effect.succeed(pill) });
    yield* Queue.offer(fallbackSays, { kind: "failed", reason: "slow" });
    yield* session.boards.pipe(
      Stream.filter(({ path }) => path === "thread"),
      Stream.runHead,
    );
    assert.isFalse(
      yield* session.hear({ id: "u1", text: "mail Kim the notes", final: true, typed: false }),
    );
    yield* Queue.offer(grants, granted("c1"));
    yield* call.take({ state: "wanted" });
    yield* line("connect");
    yield* call.take({ callId: "c1", state: "idle" });
    yield* line("stay");
    yield* session.reported(pill, "Send them to Kim?");
    yield* Ref.set(free, true);
    yield* session.turnEnded!;
    const hello = yield* line("hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    assert.include(hello.hello.recent, "They said (0 seconds ago): mail Kim the notes");
    assert.include(hello.hello.recent, "Tandem answered (0 seconds ago): Send them to Kim?");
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

it.effect("words nobody could read stay with the fallback after an account change", () =>
  Effect.gen(function* () {
    const { session, call, reads, line, joins, fallbackSays, accountIs, grants } =
      yield* makeSession;
    yield* accountIs(true);
    yield* joins("c1");
    yield* session.hear({ id: "typed:1", text: "open the bank", final: true, typed: true });
    yield* Queue.take(reads);
    yield* Queue.offer(fallbackSays, { kind: "undecided" });
    yield* TestClock.adjust("40 seconds");
    yield* accountIs(false);
    yield* accountIs(true);
    yield* Queue.offer(grants, granted("c2"));
    yield* line("connect");
    yield* call.take({ callId: "c2", state: "idle" });
    const hello = yield* line("hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    assert.isUndefined(hello.hello.recent);
    yield* call.take({ callId: "c2", state: "ended", reason: "dropped" });
    yield* session.hear({ id: "u1", text: "open Mail", final: true, typed: false });
    assert.strictEqual(yield* Queue.take(reads), "|open the bank open Mail|");
  }).pipe(Effect.scoped),
);

it.effect("a new account's call isn't told what the pill's thread did before it", () =>
  Effect.gen(function* () {
    const { session, call, line, fallbackSays, accountIs, grants } = yield* makeSession;
    const pill = ThreadId.make("thread:pill");
    yield* session.joined!({ isFree: Effect.succeed(true), id: Effect.succeed(pill) });
    yield* accountIs(true);
    yield* Queue.offer(fallbackSays, { kind: "failed", reason: "slow" });
    yield* session.boards.pipe(
      Stream.filter(({ path }) => path === "thread"),
      Stream.runHead,
    );
    yield* session.hear({ id: "u1", text: "mail Kim the notes", final: true, typed: false });
    yield* accountIs(false);
    yield* session.reported(pill, "Send them to Kim?");
    yield* accountIs(true);
    // Said before the change and heard after it.
    yield* session.hear({
      id: "pc:1",
      text: "and Sam",
      final: true,
      typed: false,
      otherAccount: true,
    });
    yield* Queue.offer(grants, granted("c1"));
    yield* call.take({ state: "wanted" });
    yield* line("connect");
    yield* call.take({ callId: "c1", state: "idle" });
    const hello = yield* line("hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    assert.isUndefined(hello.hello.recent);
  }).pipe(Effect.scoped),
);

it.effect("a call that joins later gets the thread's question with the answer to it", () =>
  Effect.gen(function* () {
    const { session, call, fallback, fallbackSays, grants, line, joins, hears } =
      yield* makeSession;
    const pill = ThreadId.make("thread:pill");
    yield* session.joined!({ isFree: Effect.succeed(true), id: Effect.succeed(pill) });
    yield* Queue.offer(fallbackSays, { kind: "failed", reason: "slow" });
    yield* session.boards.pipe(
      Stream.filter(({ path }) => path === "thread"),
      Stream.runHead,
    );
    yield* session.hear({ id: "u1", text: "mail Kim the notes", final: true, typed: false });
    yield* session.reported(pill, "Send them to Kim?");
    // Said to a call, which then drops.
    yield* joins("c1");
    yield* hears("c1", 1, "no don't send them");
    yield* call.take({ callId: "c1", state: "ended", reason: "dropped" });
    yield* fallback({ actions: [{ kind: "keep" }] });
    yield* TestClock.adjust("40 seconds");
    yield* Queue.offer(grants, granted("c2"));
    yield* line("connect");
    yield* call.take({ callId: "c2", state: "idle" });
    const hello = yield* line("hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    assert.include(hello.hello.recent, "Send them to Kim?");
    assert.include(hello.hello.recent, "no don't send them");
  }).pipe(Effect.scoped),
);

it.effect("an answer to the old account's request is not for the new account's call", () =>
  Effect.gen(function* () {
    const { session, call, line, fallbackSays, accountIs, grants } = yield* makeSession;
    const pill = ThreadId.make("thread:pill");
    yield* session.joined!({ isFree: Effect.succeed(true), id: Effect.succeed(pill) });
    yield* accountIs(true);
    yield* Queue.offer(fallbackSays, { kind: "failed", reason: "slow" });
    yield* session.boards.pipe(
      Stream.filter(({ path }) => path === "thread"),
      Stream.runHead,
    );
    const asks = Effect.fnUntraced(function* (id: string, text: string) {
      yield* session.hear({ id, text, final: true, typed: false });
      yield* TestClock.adjust("1 second");
      return yield* Clock.currentTimeMillis;
    });
    const payroll = yield* asks("u1", "check the payroll");
    yield* accountIs(false);
    yield* accountIs(true);
    const weather = yield* asks("u2", "what's the weather");
    yield* session.reported(pill, "Payroll is 5 short.", payroll);
    yield* session.reported(pill, "It is sunny.", weather);
    yield* Queue.offer(grants, granted("c1"));
    yield* call.take({ state: "wanted" });
    yield* line("connect");
    yield* call.take({ callId: "c1", state: "idle" });
    const hello = yield* line("hello");
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    assert.include(hello.hello.recent, "It is sunny.");
    assert.notInclude(hello.hello.recent, "ayroll");
  }).pipe(Effect.scoped),
);

/** The thread takes a request while there is no model, and calls come and go after it. */
const threadThenCalls = Effect.gen(function* () {
  const all = yield* makeSession;
  const pill = ThreadId.make("thread:pill");
  yield* all.session.joined!({ isFree: Effect.succeed(true), id: Effect.succeed(pill) });
  yield* Queue.offer(all.fallbackSays, { kind: "failed", reason: "slow" });
  yield* all.session.boards.pipe(
    Stream.filter(({ path }) => path === "thread"),
    Stream.runHead,
  );
  /** A request to the thread, and when its turn began. */
  const asks = Effect.fnUntraced(function* (id: string, text: string) {
    yield* all.session.hear({ id, text, final: true, typed: false });
    yield* TestClock.adjust("1 second");
    return yield* Clock.currentTimeMillis;
  });
  const drops = (callId: string) =>
    all.call
      .take({ callId, state: "ended", reason: "dropped" })
      .pipe(Effect.andThen(all.fallback({ actions: [{ kind: "keep" }] })));
  /** What a new call is told of before it. */
  const told = Effect.fnUntraced(function* (callId: string) {
    const hello = yield* all.joins(callId);
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    return hello.hello.recent ?? "";
  });
  return {
    ...all,
    reported: (text: string, at: number) => all.session.reported(pill, text, at),
    asks,
    drops,
    told,
  };
});

it.effect("every call that joins is told the thread's question with its answer, in order", () =>
  Effect.gen(function* () {
    const { asks, reported, told, hears, drops } = yield* threadThenCalls;
    yield* reported("Send them to Kim?", yield* asks("u1", "mail Kim the notes"));
    yield* told("c1");
    yield* hears("c1", 1, "no don't send them", { final: true });
    yield* drops("c1");
    yield* TestClock.adjust("6 minutes");
    for (const callId of ["c2", "c3"]) {
      const recent = yield* told(callId);
      const [question, answer] = ["Send them to Kim?", "no don't send them"].map((text) =>
        recent.indexOf(text),
      );
      assert.isTrue(question! >= 0 && answer! > question!, recent);
      yield* drops(callId);
      yield* TestClock.adjust("1 minute");
    }
  }).pipe(Effect.scoped),
);

it.effect("a call that joins is told what a corrected yes answered, before the next question", () =>
  Effect.gen(function* () {
    const { asks, reported, told, hears, drops } = yield* threadThenCalls;
    const mail = yield* asks("u1", "mail Kim the notes");
    yield* reported("Send them to Kim?", mail);
    yield* told("c1");
    yield* hears("c1", 1, "yes");
    yield* reported("Also text Sam?", mail);
    yield* hears("c1", 2, "Yes.", { final: true });
    yield* drops("c1");
    const recent = yield* told("c2");
    const places = ["Send them to Kim?", "Yes.", "Also text Sam?"].map((text) =>
      recent.indexOf(text),
    );
    assert.isTrue(places[0]! >= 0 && places[0]! < places[1]! && places[1]! < places[2]!, recent);
  }).pipe(Effect.scoped),
);

it.effect(
  "a call that joins, or joins again, is told no answer to a request from before Stop",
  () =>
    Effect.gen(function* () {
      const { session, asks, reported, told, drops } = yield* threadThenCalls;
      const mail = yield* asks("u1", "mail Kim the notes");
      yield* session.stop;
      const weather = yield* asks("u2", "what's the weather");
      yield* reported("Send them to Kim?", mail);
      yield* reported("It is sunny.", weather);
      for (const callId of ["c1", "c2"]) {
        const recent = yield* told(callId);
        assert.include(recent, "It is sunny.");
        assert.notInclude(recent, "Kim");
        yield* drops(callId);
        yield* TestClock.adjust("1 second");
      }
    }).pipe(Effect.scoped),
);

it.effect("no call of a new account is told of the old one's request, however often it joins", () =>
  Effect.gen(function* () {
    const { accountIs, asks, reported, told, drops } = yield* threadThenCalls;
    yield* accountIs(true);
    const payroll = yield* asks("u1", "check the payroll");
    yield* accountIs(false);
    yield* accountIs(true);
    const weather = yield* asks("u2", "what's the weather");
    yield* reported("Payroll is 5 short.", payroll);
    yield* reported("It is sunny.", weather);
    for (const callId of ["c1", "c2"]) {
      const recent = yield* told(callId);
      assert.include(recent, "It is sunny.");
      assert.notInclude(recent, "ayroll");
      yield* drops(callId);
      yield* TestClock.adjust("1 second");
    }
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

it.effect.each(["call", "fallback"] as const)(
  "what was said before Stop stays called off when it is heard after it: the %s",
  (path) =>
    Effect.gen(function* () {
      const { session, call, reads, launched, joins, hears, decides } = yield* makeSession;
      if (path === "call") yield* joins("c1");
      const say = (rev: number, text: string, quietMs: number, utterance = 1) =>
        path === "call"
          ? hears("c1", rev, text, { utterance, quietMs })
          : session.hear({
              id: `u${utterance}`,
              text,
              typed: false,
              final: quietMs > 500,
              quietMs,
            });
      yield* TestClock.adjust("10 seconds");
      yield* say(1, "send the notes to", 100);
      yield* Queue.clear(reads);
      yield* session.stop;
      yield* TestClock.adjust("800 millis");
      yield* say(2, "send the notes to Brian", 1000);
      yield* none(reads);
      if (path === "call") yield* decides("c1", "d1", 2, start("Send the notes to Brian"));
      yield* TestClock.adjust("2 seconds");
      yield* say(3, "what's the weather", 100, 2);
      if (path === "call") yield* call.take({ callId: "c1", state: "ended", reason: "dropped" });
      assert.strictEqual(yield* Queue.take(reads), "||what's the weather");
      yield* none(launched);
    }).pipe(Effect.scoped),
);

const TEXTING = ThreadId.make("thread:Text Sam");
const SEND_SAM = { action: "send", what: "Running late", to: "Sam" } as const;
const ask = (what: string = SEND_SAM.what): TandemAction => ({
  kind: "approve",
  bubbleId: "b1",
  ...SEND_SAM,
  what,
});
const clearly = (what?: string, words = "send it to Sam"): ReadonlyArray<TandemAction> => [
  ask(what),
  { kind: "approved", bubbleId: "b1", via: "instruction", words },
];
const KEEP: TandemAction = { kind: "keep" };
const yes = (bubbleId = "b1"): TandemAction => ({
  kind: "approved",
  bubbleId,
  via: "spoken-yes",
  words: "yes",
});

/** On the call `c1`, a bubble `b1` that texts Sam once it may. */
const texting = Effect.gen(function* () {
  const all = yield* makeSession;
  yield* all.joins("c1");
  yield* all.hears("c1", 1, "text Sam", { final: true });
  yield* all.decides("c1", "d1", 1, start("Text Sam"));
  yield* Queue.take(all.launched);
  yield* all.session.boards.pipe(
    Stream.filter(({ bubbles }) => bubbles[0]?.threadId === TEXTING),
    Stream.runHead,
  );
  const step = () =>
    all.approvals.check({
      threadId: TEXTING,
      action: "send",
      tool: "t3_messaging_send",
      input: { text: "Running late" },
    });
  /** Everything told to a bubble, once nothing is left to do. */
  const told = Effect.gen(function* () {
    yield* TestClock.adjust("1 milli");
    return (yield* Queue.size(all.sent)) === 0 ? [] : yield* Queue.takeAll(all.sent);
  });
  const drops = all.call.take({ callId: "c1", state: "ended", reason: "dropped" });
  /** The next report the call gets. */
  const report = Effect.gen(function* () {
    while (true) {
      const next = yield* all.line("frame");
      if ("frame" in next && next.frame.type === "report") return next.frame;
    }
  });
  /** The session takes the call's decisions in the background. */
  const decides = (...made: Parameters<typeof all.decides>) =>
    all.decides(...made).pipe(Effect.andThen(TestClock.adjust("1 milli")));
  return { ...all, decides, step, told, drops, report };
});
const GIVEN = "[Approved by the user] send (Sam): Running late";

it.effect("a step dropped at No stays dropped when the whole sentence is judged a yes", () =>
  Effect.gen(function* () {
    // Heard as "No", the bubble goes; heard as "Yes", the same decision at the end sends.
    for (const [first, middle, given] of [
      ["no", { kind: "pop", bubbleId: "b1" }, []],
      ["yes", yes(), [GIVEN]],
    ] as const) {
      yield* Effect.gen(function* () {
        const { hears, decides, step, told, sent } = yield* texting;
        yield* decides("c1", "d2", 1, ask());
        yield* Queue.clear(sent);
        yield* hears("c1", 2, first, { utterance: 2 });
        yield* decides("c1", "d3", 2, middle);
        yield* hears("c1", 3, `${first} don't send it`, { utterance: 2, final: true });
        yield* decides("c1", "d4", 3, yes());
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(yield* told, [...given]);
        assert.strictEqual(yield* step(), given.length === 0 ? "off-board" : "approved");
      }).pipe(Effect.scoped);
    }
  }),
);

it.effect("an approval from the call waits for its words, and one that was misheard is none", () =>
  Effect.gen(function* () {
    const { hears, decides, step, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    const say = (rev: number, text: string, settled = 0) =>
      hears("c1", rev, text, { utterance: 2, settled });
    yield* say(2, "yes");
    yield* decides("c1", "d3", 2, yes());
    assert.deepStrictEqual(yield* told, []);
    yield* say(3, "yesterday", 1);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");

    yield* say(4, "yesterday no yes", 2);
    yield* decides("c1", "d4", 4, yes());
    assert.deepStrictEqual(yield* told, []);
    yield* hears("c1", 5, "yesterday no yes", { utterance: 2, final: true });
    assert.deepStrictEqual(yield* told, [GIVEN]);
    assert.strictEqual(yield* step(), "approved");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { rest: "honey dinner at six is fine", again: [], counts: false },
  { rest: "send it", again: [yes()], counts: true },
  { rest: "", again: undefined, counts: true },
  { rest: "actually no", again: undefined, counts: false },
])("a yes on the call counts once its sentence ended and the call still means it: %o", (one) =>
  Effect.gen(function* () {
    const { hears, decides, step, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2 });
    yield* decides("c1", "d3", 2, yes());
    yield* hears("c1", 3, "yes", { utterance: 2, settled: 1 });
    assert.deepStrictEqual(yield* told, []);
    const all = `yes ${one.rest}`.trim();
    yield* hears("c1", 4, all, { utterance: 2, settled: 1 });
    if (one.again) yield* decides("c1", "d4", 4, ...one.again);
    assert.deepStrictEqual(yield* told, []);
    yield* hears("c1", 5, all, { utterance: 2, final: true });
    assert.deepStrictEqual(yield* told, one.counts ? [GIVEN] : []);
    assert.strictEqual(yield* step(), one.counts ? "approved" : "refused");
  }).pipe(Effect.scoped),
);

it.effect("a yes in a sentence that the call dropped in the middle of sends nothing", () =>
  Effect.gen(function* () {
    const { hears, decides, drops, session, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, settled: 1 });
    yield* decides("c1", "d3", 2, yes());
    yield* drops;
    yield* session.hear({ id: "m1", text: "what's the weather", final: true, typed: false });
    assert.deepStrictEqual(yield* told, []);
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { quote: "send it to Sam", approves: false },
  { quote: undefined, approves: false },
  { quote: "", approves: false },
  { quote: "'text  sam, i'm LATE.'", approves: true },
])("an approval from the call rests on words the user said: %o", ({ quote, approves }) =>
  Effect.gen(function* () {
    const { hears, decides, launched, session, step, told } = yield* texting;
    const words = quote === undefined ? {} : { words: quote };
    yield* hears("c1", 2, "text Sam – I’m late", { utterance: 2, final: true });
    // For a bubble on the board, for a yes, and for one that starts.
    yield* decides("c1", "d2", 2, ask(), {
      kind: "approved",
      bubbleId: "b1",
      via: "instruction",
      ...words,
    });
    assert.strictEqual(yield* step(), approves ? "approved" : "refused");
    if (approves) return assert.deepStrictEqual(yield* told, [GIVEN]);
    yield* decides("c1", "d3", 2, {
      kind: "approved",
      bubbleId: "b1",
      via: "spoken-yes",
      ...words,
    });
    assert.deepStrictEqual(yield* told, []);
    yield* decides("c1", "d4", 2, {
      kind: "start",
      goal: "Tell Kim",
      clear: { ...SEND_SAM, to: "Kim", ...words },
    });
    yield* Queue.take(launched);
    const { bubbles } = yield* session.board;
    // Both are the user's to answer.
    assert.deepStrictEqual(
      bubbles.map(({ approval }) => [approval?.to, approval?.approved]),
      [
        ["Sam", undefined],
        ["Kim", undefined],
      ],
    );
  }).pipe(Effect.scoped),
);

const reply = (text: string) => ({ kind: "reply" as const, text });
const repliesOf = Effect.fnUntraced(function* ({
  session,
}: Pick<Effect.Success<typeof makeSession>, "session">) {
  const replies = yield* Queue.unbounded<string>();
  yield* session.outputs.pipe(
    Stream.runForEach((output) =>
      output.kind === "reply" ? Queue.offer(replies, output.text) : Effect.void,
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  return replies;
});

it.effect("what is typed during a call and what is said each get their reply", () =>
  Effect.gen(function* () {
    const made = yield* texting;
    const { hears, decides, session, fallback } = made;
    const replies = yield* repliesOf(made);
    yield* hears("c1", 2, "what is seventeen times three", { utterance: 2 });
    yield* session.hear({ id: "typed:1", text: "mute the music", final: true, typed: true });
    yield* fallback({ actions: [reply("Muted.")] });
    yield* decides("c1", "d2", 2, reply("It is 51."));
    yield* hears("c1", 3, "what is seventeen times three", { utterance: 2, final: true });
    yield* decides("c1", "d3", 3, reply("That is 51."));
    assert.deepStrictEqual(yield* Queue.takeAll(replies), ["Muted.", "It is 51."]);
  }).pipe(Effect.scoped),
);

it.effect("a second typed message gets its reply while the user speaks on", () =>
  Effect.gen(function* () {
    const made = yield* texting;
    const { hears, session, fallback } = made;
    const replies = yield* repliesOf(made);
    const types = (id: string, text: string) =>
      session.hear({ id: `typed:${id}`, text, final: true, typed: true });
    yield* types("1", "mute the music");
    yield* fallback({ actions: [reply("Muted.")] });
    yield* hears("c1", 2, "what is", { utterance: 2 });
    yield* types("2", "open mail");
    yield* hears("c1", 3, "what is seventeen times three", { utterance: 2 });
    yield* fallback({ actions: [reply("Mail is open.")] });
    yield* fallback({ actions: [reply("I opened Mail.")] });
    assert.deepStrictEqual(yield* Queue.takeAll(replies), ["Muted.", "Mail is open."]);
  }).pipe(Effect.scoped),
);

it.effect("the call replies once to the same words, and not while a bubble speaks", () =>
  Effect.gen(function* () {
    const made = yield* texting;
    const { hears, decides, session, report } = made;
    const replies = yield* repliesOf(made);
    yield* hears("c1", 2, "what is seventeen times three", { utterance: 2 });
    yield* decides("c1", "d2", 2, reply("It is 51."));
    yield* hears("c1", 3, "what is seventeen times three", { utterance: 2, final: true });
    yield* decides("c1", "d3", 3, reply("That is 51."));
    yield* hears("c1", 4, "did you text Sam", { utterance: 3, final: true });
    yield* session.telling!(TEXTING, "It is ready for Sam.");
    yield* decides("c1", "d4", 4, reply("Not yet."));
    assert.include((yield* report).text, "It is ready for Sam.");
    assert.deepStrictEqual(yield* Queue.takeAll(replies), ["It is 51."]);
  }).pipe(Effect.scoped),
);

it.effect("an instruction the call is still hearing is approved as it ended", () =>
  Effect.gen(function* () {
    const { hears, decides, told } = yield* texting;
    yield* hears("c1", 2, "send Sam the spring", { utterance: 2 });
    yield* decides("c1", "d2", 2, ...clearly("The spring", "send Sam the spring"));
    // Its first words settle before the call has decided on the last one.
    yield* hears("c1", 3, "send Sam the spring notes", { utterance: 2, settled: 4 });
    assert.deepStrictEqual(yield* told, []);
    yield* decides("c1", "d3", 3, ...clearly("The spring notes", "send Sam the spring notes"));
    yield* hears("c1", 4, "send Sam the spring notes", { utterance: 2, final: true });
    assert.deepStrictEqual(yield* told, ["[Approved by the user] send (Sam): The spring notes"]);
  }).pipe(Effect.scoped),
);

it.effect.each(["approves", "keeps", "drops"] as const)(
  "the call decides again once a sentence has ended that it approved a part of: it %s",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, told, session, report, drops, news, step } = yield* texting;
      const question = Effect.map(session.board, ({ bubbles }) => bubbles[0]!.approval);
      yield* hears("c1", 2, "send it to Sam please", { utterance: 2, settled: 4 });
      yield* decides("c1", "d2", 2, ...clearly());
      yield* hears("c1", 3, "send it to Sam please", { utterance: 2, final: true });
      assert.deepStrictEqual(yield* told, []);
      assert.isUndefined(yield* question);
      assert.include((yield* report).text, "send it to Sam please");
      if (how === "drops") {
        yield* drops;
        assert.include((yield* Queue.takeAll(news)).join(), "send it to Sam please");
      } else {
        yield* decides("c1", "d3", 3, ...(how === "approves" ? clearly() : [KEEP]));
      }
      assert.deepStrictEqual(yield* told, how === "approves" ? [GIVEN] : []);
      if (how === "approves") return;
      assert.isTrue((yield* question) !== undefined && (yield* question)!.approved === undefined);
      assert.strictEqual(yield* step(), "refused");
    }).pipe(Effect.scoped),
);

it.effect.each(["approves", "keeps"] as const)(
  "a sentence that ends with the microphone off costs the call nothing: the fallback %s",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, told, session, fallback, news } = yield* texting;
      yield* hears("c1", 2, "send it to Sam please", { utterance: 2, settled: 4 });
      yield* decides("c1", "d2", 2, ...clearly());
      yield* session.listens("off");
      yield* hears("c1", 3, "send it to Sam please", { utterance: 2, final: true });
      assert.include((yield* Queue.takeAll(news)).join(), "send it to Sam please");
      yield* TestClock.adjust("11 seconds");
      assert.strictEqual((yield* session.board).path, "call");
      yield* fallback({ actions: how === "approves" ? clearly() : [KEEP] });
      assert.deepStrictEqual(yield* told, how === "approves" ? [GIVEN] : []);
      const { approval } = (yield* session.board).bubbles[0]!;
      assert.strictEqual(approval?.approved !== undefined, how === "approves");
      assert.isDefined(approval);
    }).pipe(Effect.scoped),
);

it.effect.each(["by click", "by voice"] as const)(
  "a No %s holds when the call then approves the step from what was said before it",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, told, step, session, approvals, launched } = yield* texting;
      yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
      yield* decides("c1", "d2", 2, ask());
      const clear = (words: string) => ({
        kind: "start" as const,
        goal: "Tell Sam",
        clear: { ...SEND_SAM, words },
      });
      if (how === "by click") {
        yield* approvals.declined((yield* session.board).bubbles[0]!.approval!.id);
        yield* decides("c1", "d3", 2, ...clearly());
        assert.strictEqual(yield* step(), "refused");
      } else {
        yield* hears("c1", 3, "no don't", { utterance: 3, final: true });
        yield* decides("c1", "d3", 3, { kind: "pop", bubbleId: "b1" });
        yield* decides("c1", "d4", 3, clear("send it to Sam"));
        yield* Queue.take(launched);
      }
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* told, []);
      assert.isUndefined((yield* session.board).bubbles[0]!.approval?.approved);
      // Asked for once more, it goes out.
      yield* hears("c1", 4, "okay send it to Sam", { utterance: 4, final: true });
      if (how === "by click") yield* decides("c1", "d5", 4, ...clearly());
      else {
        yield* decides("c1", "d5", 4, clear("send it to Sam"));
        yield* Queue.take(launched);
      }
      yield* TestClock.adjust("1 second");
      const { bubbles } = yield* session.board;
      assert.isDefined(bubbles.at(-1)!.approval?.approved);
    }).pipe(Effect.scoped),
);

const tellSam = (words: string): TandemAction => ({
  kind: "start",
  goal: "Tell Sam",
  clear: { ...SEND_SAM, words },
});
const POP: TandemAction = { kind: "pop", bubbleId: "b1" };

it.effect.each([
  ["closing the bubble", "closed", undefined],
  ["a No that asks for something else", "no text Kim instead", { ...SEND_SAM, to: "Kim" }],
  ["a No beside other work", "no don't open Mail", undefined],
] as const)("%s holds against what was said before it", ([, no, step]) =>
  Effect.gen(function* () {
    const { hears, decides, told, session, launched } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
    yield* decides("c1", "d2", 2, ask());
    const instead = { ...start("Do that"), ...(step && { clear: { ...step, words: no } }) };
    if (no === "closed") yield* session.pop("b1");
    else {
      yield* hears("c1", 3, no, { utterance: 3, final: true });
      yield* decides("c1", "d3", 3, POP, instead);
      yield* Queue.take(launched);
      yield* TestClock.adjust("1 second");
      // What they asked for instead is not held up.
      const { approval } = (yield* session.board).bubbles[0]!;
      assert.strictEqual(approval?.approved !== undefined, step !== undefined);
    }
    yield* told;
    yield* decides("c1", "d4", no === "closed" ? 2 : 3, tellSam("send it to Sam"));
    yield* Queue.take(launched);
    yield* TestClock.adjust("5 seconds");
    assert.deepStrictEqual(yield* told, []);
    const { approval } = (yield* session.board).bubbles.at(-1)!;
    assert.isUndefined(approval?.approved);
    // Beside other work it may have been a move, so it is not dropped silently.
    assert.strictEqual(approval !== undefined, no !== "closed");
  }).pipe(Effect.scoped),
);

it.effect.each(["start", "slip"] as const)(
  "the text that a correction replaced is a question if it comes up again: %s",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, frame, session, launched } = yield* texting;
      yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
      yield* decides("c1", "d2", 2, ask());
      yield* hears("c1", 3, "no say I'm ill", { utterance: 3, final: true });
      const clear = { ...SEND_SAM, what: "I'm ill", words: "no say I'm ill" };
      if (how === "start")
        yield* decides("c1", "d3", 3, POP, { kind: "start", goal: "Say I'm ill", clear });
      else {
        const slip = { action: "tell", target: "Sam I'm ill", clear };
        const heard = { rev: 3, settled: 0, tentative: true, audioMs: 300 };
        yield* frame("c1", {
          type: "decision",
          decision: { id: "d3", heard, actions: [POP], slip },
        });
      }
      yield* Queue.take(launched);
      yield* decides("c1", "d4", 3, tellSam("send it to Sam"));
      yield* Queue.take(launched);
      yield* TestClock.adjust("5 seconds");
      const [ill, late] = (yield* session.board).bubbles.map(({ approval }) => approval);
      assert.isDefined(ill?.approved);
      assert.deepInclude(late, SEND_SAM);
      assert.isUndefined(late?.approved);
    }).pipe(Effect.scoped),
);

it.effect("a new version of a step in one breath with its No is no No to that step", () =>
  Effect.gen(function* () {
    const { hears, decides, session, launched } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
    yield* decides("c1", "d2", 2, ask());
    yield* hears("c1", 3, "no say I'm ill", { utterance: 3, final: true });
    const ill = { ...SEND_SAM, what: "I'm ill", words: "send it to Sam" };
    yield* decides("c1", "d3", 3, POP, { kind: "start", goal: "Tell Sam", clear: ill });
    yield* Queue.take(launched);
    yield* decides("c1", "d4", 3, { kind: "start", goal: "Tell Sam more", clear: ill });
    yield* Queue.take(launched);
    yield* TestClock.adjust("1 second");
    assert.isDefined((yield* session.board).bubbles[0]!.approval?.approved);
  }).pipe(Effect.scoped),
);

it.effect("a yes from before a No on the card is still a question for somebody else", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked, launched, session, approvals } =
      yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* Ref.set(meant, NOT_MEANT);
    yield* TestClock.adjust("2 seconds");
    yield* approvals.declined((yield* session.board).bubbles[0]!.approval!.id);
    yield* TestClock.adjust("500 millis");
    const heard = { utterance: 2, final: true, quietMs: 800 };
    yield* hears("c1", 2, "yes honey dinner at six", heard);
    const clear = { ...SEND_SAM, to: "Kim", words: "yes" };
    yield* decides("c1", "d3", 2, { kind: "start", goal: "Tell Kim", clear });
    yield* Queue.take(launched);
    assert.strictEqual(yield* Queue.size(meantAsked), 1);
    assert.deepStrictEqual(yield* told, []);
    const { approval } = (yield* session.board).bubbles.at(-1)!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect.each(["its bubble", "a new bubble"] as const)(
  "a No to a refused call's question makes older words a question in %s, also for Kim",
  (where) =>
    Effect.gen(function* () {
      const { hears, decides, step, told, launched, session, approvals } = yield* texting;
      yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
      yield* step();
      yield* decides("c1", "d2", 2, KEEP);
      yield* hears("c1", 3, "text Kim the notes", { utterance: 3, final: true });
      yield* approvals.declined((yield* session.board).bubbles[0]!.approval!.id);
      const [to, words] =
        where === "its bubble" ? ["Kim", "text Kim the notes"] : ["Sam", "send it to Sam"];
      const notes = { action: "send", what: "The notes", to } as const;
      if (where === "its bubble") {
        const approve = { kind: "approve", bubbleId: "b1", ...notes } as const;
        const approved = { kind: "approved", bubbleId: "b1", via: "instruction", words } as const;
        yield* decides("c1", "d3", 3, approve, approved);
      } else {
        yield* decides("c1", "d3", 3, {
          kind: "start",
          goal: "Tell Sam",
          clear: { ...notes, words },
        });
        yield* Queue.take(launched);
      }
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* told, []);
      const { approval } = (yield* session.board).bubbles.at(-1)!;
      assert.deepInclude(approval, notes);
      assert.isUndefined(approval?.approved);
    }).pipe(Effect.scoped),
);

it.effect("a request that the call heard go on into something else sends nothing", () =>
  Effect.gen(function* () {
    const { hears, decides, step, told, session } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2, settled: 4 });
    yield* decides("c1", "d2", 2, ...clearly());
    const more = "send it to Sam but check with me first";
    yield* hears("c1", 3, more, { utterance: 2, settled: 8 });
    yield* decides("c1", "d3", 3, { kind: "keep" });
    assert.deepStrictEqual(yield* told, []);
    yield* hears("c1", 4, more, { utterance: 2, final: true });
    yield* decides("c1", "d4", 4, { kind: "keep" });
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect("a decision on words that were rewritten before it arrived approves nothing", () =>
  Effect.gen(function* () {
    const { hears, decides, step, told } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2 });
    yield* hears("c1", 3, "send it to Samantha", { utterance: 2 });
    yield* decides("c1", "d2", 2, ...clearly());
    yield* hears("c1", 4, "send it to Samantha", { utterance: 2, final: true });
    yield* decides("c1", "d3", 4);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
  }).pipe(Effect.scoped),
);

it.effect("a yes on the call is for the version on screen where it ended in the audio", () =>
  Effect.gen(function* () {
    const { session, approvals, hears, decides, frame, told } = yield* texting;
    yield* TestClock.adjust("10 seconds");
    yield* decides("c1", "d2", 1, ask());
    const { id } = (yield* session.board).bubbles[0]!.approval!;
    yield* approvals.shown(id, 1);
    yield* TestClock.adjust("5 seconds");
    yield* decides("c1", "d3", 1, ask("Running late, sorry"));
    yield* approvals.shown(id, 2);
    yield* TestClock.adjust("1 second");
    yield* hears("c1", 20, "yes", { utterance: 2 });
    yield* TestClock.adjust("3 seconds");
    yield* hears("c1", 50, "yes", { utterance: 2, final: true });
    // Heard 3 s further, this decision still rests on the yes that ended 2 s into the call.
    yield* frame("c1", {
      type: "decision",
      decision: {
        id: "d4",
        heard: { rev: 50, settled: 3, tentative: false, audioMs: 2000 },
        actions: [yes()],
      },
    });
    assert.deepStrictEqual(yield* told, [`${GIVEN}, sorry`]);
  }).pipe(Effect.scoped),
);

it.effect("stop calls off an approval the call was still hearing", () =>
  Effect.gen(function* () {
    const { session, hears, decides, step, told } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2 });
    yield* decides("c1", "d2", 2, ...clearly());
    yield* session.stop;
    yield* decides("c1", "d3", 2, ...clearly());
    yield* hears("c1", 3, "send it to Sam", { utterance: 2, final: true });
    yield* hears("c1", 4, "what's the weather", { utterance: 3, final: true });
    yield* decides("c1", "d4", 4);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
  }).pipe(Effect.scoped),
);

it.effect("the call hears of Stop, and what it quotes from before is a question", () =>
  Effect.gen(function* () {
    const { session, hears, decides, step, told, report } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
    yield* session.stop;
    assert.include((yield* report).text, "pressed Stop");
    yield* hears("c1", 3, "what's the weather", { utterance: 3, final: true });
    const [approve, approved] = clearly();
    yield* decides("c1", "d2", 3, approve!, {
      ...approved!,
      words: "send it to Sam",
    } as TandemAction);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect.each([{ bubbles: 0 }, { bubbles: 1 }])(
  "the call is told of every Stop, once the board shows it: %o",
  ({ bubbles }) =>
    Effect.gen(function* () {
      const { session, launched, line, joins, hears, decides } = yield* makeSession;
      yield* joins("c1");
      if (bubbles > 0) {
        yield* hears("c1", 1, "open the dashboard", { final: true });
        yield* decides("c1", "d1", 1, start("Open the dashboard"));
        yield* Queue.take(launched);
        yield* TestClock.adjust("1 milli");
      }
      for (const _ of [1, 2]) {
        yield* session.stop;
        yield* TestClock.adjust("1 milli");
        const told: Array<TandemCallClientFrame> = [];
        while (!told.some((frame) => frame.type === "board" && frame.stopped === true)) {
          const next = yield* line("frame");
          if ("frame" in next) told.push(next.frame);
        }
        const last = told.at(-1);
        assert.isTrue(last?.type === "board" && Array.isArray(last.changed));
        assert.isTrue(last?.type === "board" && Array.isArray(last.removed));
      }
    }).pipe(Effect.scoped),
);

it.effect("words rewritten across Stop approve nothing, on that call or on the next one", () =>
  Effect.gen(function* () {
    const { session, hears, decides, drops, joins, fallback, step, told } = yield* texting;
    yield* hears("c1", 2, "text Sam at five thirty", { utterance: 2 });
    yield* session.stop;
    yield* hears("c1", 3, "Text Sam at 5:30 don't delete the report", {
      utterance: 2,
      final: true,
    });
    yield* decides("c1", "d2", 3, ...clearly(undefined, "Text Sam at 5:30"));
    yield* decides("c1", "d3", 3, ask(), {
      kind: "approved",
      bubbleId: "b1",
      via: "instruction",
      words: "delete the report",
    });
    assert.deepStrictEqual(yield* told, []);
    yield* drops;
    yield* fallback({ actions: [{ kind: "keep" }] });
    const hello = yield* joins("c2");
    if (!("hello" in hello) || hello.hello.type !== "hello") return assert.fail("no hello");
    // All of it, with what had been heard as Stop came.
    assert.include(hello.hello.recent, "Text Sam at 5:30 don't delete the report");
    assert.include(hello.hello.recent, "text Sam at five thirty");
    yield* decides("c2", "d1", 0, ...clearly(undefined, "Text Sam at 5:30"));
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
  }).pipe(Effect.scoped),
);

it.effect("a typed message nobody could read ends in one question, and is then over", () =>
  Effect.gen(function* () {
    const { session, hears, decides, drops, fallback, fallbackSays, reads, step, told } =
      yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2 });
    yield* decides("c1", "d2", 2, ...clearly());
    yield* session.hear({ id: "typed:1", text: "don't send it", final: true, typed: true });
    // The call goes on while the typed words wait for their answer, and after it was unreadable.
    yield* hears("c1", 3, "send it to Sam um", { utterance: 2 });
    yield* decides("c1", "d3", 3, { kind: "keep" });
    yield* hears("c1", 4, "send it to Sam um", { utterance: 2, final: true });
    assert.deepStrictEqual(yield* told, []);
    yield* Queue.offer(fallbackSays, { kind: "undecided" });
    yield* decides("c1", "d4", 4, { kind: "keep" });
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);

    yield* hears("c1", 5, "send it to Sam now", { utterance: 3, final: true });
    const [asked, approved] = clearly();
    const quoted = { ...approved!, words: "send it to Sam now" } as TandemAction;
    yield* decides("c1", "d5", 5, asked!, quoted);
    assert.deepStrictEqual(yield* told, [GIVEN]);

    // Those words are kept until there is an answer to them, and nothing else from so long ago is.
    yield* Queue.clear(reads);
    yield* TestClock.adjust("20 minutes");
    yield* hears("c1", 6, "what's the weather", { utterance: 4 });
    yield* drops;
    assert.strictEqual(yield* Queue.take(reads), "|don't send it|what's the weather");
    yield* fallback({ actions: [{ kind: "keep" }] });
    yield* session.hear({ id: "c1:4", text: "what's the weather now", final: true, typed: false });
    assert.strictEqual(yield* Queue.take(reads), "|what's the weather now|");
  }).pipe(Effect.scoped),
);

it.effect("going to sleep on the call ends an approval that was still being heard", () =>
  Effect.gen(function* () {
    const { hears, decides, frame, step, told } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2 });
    yield* decides("c1", "d2", 2, ...clearly());
    yield* decides("c1", "d3", 2, { kind: "listen", state: "sleeping" });
    yield* frame("c1", { type: "wake" });
    yield* hears("c1", 3, "what's the weather", { utterance: 3, final: true });
    yield* decides("c1", "d4", 3);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
  }).pipe(Effect.scoped),
);

it.effect("nothing said while Tandem sleeps on the call approves a step", () =>
  Effect.gen(function* () {
    const { session, hears, decides, step, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "go to sleep", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, { kind: "listen", state: "sleeping" });
    // Said to someone else before the call knew: the helper keeps the words back, not the decision.
    yield* decides("c1", "d4", 4, { ...yes(), words: "go to sleep" } as TandemAction);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    assert.strictEqual((yield* session.board).bubbles[0]?.approval?.what, "Running late");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { heard: "yes", counts: true },
  { heard: "yesterday", counts: false },
])(
  "a yes the call had not settled counts once the Mac hears it again: $heard",
  ({ heard, counts }) =>
    Effect.gen(function* () {
      const { session, hears, decides, drops, fallback, step, told } = yield* texting;
      yield* decides("c1", "d2", 1, ask());
      yield* hears("c1", 2, "yes", { utterance: 2 });
      yield* decides("c1", "d3", 2, yes());
      yield* drops;
      assert.deepStrictEqual(yield* told, []);
      yield* session.hear({ id: "c1:2", text: heard, final: true, typed: false });
      assert.deepStrictEqual(yield* told, counts ? [GIVEN] : []);
      yield* fallback({ actions: counts ? [yes()] : [] });
      assert.deepStrictEqual(yield* told, []);
      assert.strictEqual(yield* step(), counts ? "approved" : "refused");
    }).pipe(Effect.scoped),
);

it.effect("a yes the call never settled is asked again when the microphone was closed", () =>
  Effect.gen(function* () {
    const { session, hears, decides, drops, fallback, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2 });
    yield* decides("c1", "d3", 2, yes());
    yield* session.listens("off");
    yield* drops;
    yield* TestClock.adjust("2 hours");
    yield* session.listens("listening");
    yield* session.hear({ id: "u9", text: "what's the weather", final: true, typed: false });
    yield* fallback({ actions: [] });
    assert.deepStrictEqual(yield* told, []);
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect("an answer nobody can read approves nothing that the user went on about", () =>
  Effect.gen(function* () {
    const { session, drops, fallback, fallbackSays, step, told } = yield* texting;
    yield* drops;
    const say = (text: string, final = false) =>
      session.hear({ id: "u2", text, final, typed: false });
    yield* say("send it to Sam");
    yield* fallback({ actions: clearly() });
    yield* say("send it to Sam when you can");
    yield* Queue.offer(fallbackSays, { kind: "undecided" });
    assert.deepStrictEqual(yield* told, []);
    yield* say("send it to Sam when you can", true);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    // The next answer has read it all.
    yield* fallback({ actions: clearly() });
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

it.effect("an instruction the user went on about is a question again when no model is left", () =>
  Effect.gen(function* () {
    const { session, drops, fallback, fallbackSays, step, told } = yield* texting;
    yield* drops;
    const say = (text: string, final = false) =>
      session.hear({ id: "u2", text, final, typed: false });
    yield* say("send it to Sam");
    yield* fallback({ actions: clearly() });
    yield* say("send it to Sam no wait", true);
    yield* Queue.offer(fallbackSays, { kind: "failed", reason: "slow" });
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect("what the fallback approved is not approved again by the call that takes over", () =>
  Effect.gen(function* () {
    const { session, joins, decides, drops, fallback, launched, step, told } = yield* texting;
    yield* drops;
    yield* session.hear({ id: "u2", text: "send it to Sam", final: true, typed: false });
    yield* fallback({ actions: clearly() });
    assert.deepStrictEqual(yield* told, [GIVEN]);
    yield* session.hear({ id: "u3", text: "and mail Kim", final: true, typed: false });
    yield* fallback({
      actions: [start("Mail Kim"), { ...SEND_SAM, kind: "approve", bubbleId: "b2", to: "Kim" }],
    });
    yield* Queue.take(launched);
    yield* session.hear({ id: "u4", text: "yes", final: true, typed: false });
    yield* fallback({ actions: [yes("b2")] });
    assert.lengthOf(yield* told, 1);

    // The new call reads the last half minute, with no word on what was already acted on.
    const hello = yield* joins("c2");
    assert.isTrue("hello" in hello && hello.hello.type === "hello");
    yield* decides("c2", "d1", 0, ...clearly());
    yield* decides("c2", "d2", 0, ask("On my way"), yes());
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "approved");
    assert.isUndefined((yield* session.board).bubbles[0]?.approval?.approved);
  }).pipe(Effect.scoped),
);

it.effect("a finished send is not approved again by the call that takes over", () =>
  Effect.gen(function* () {
    const { session, threadEvents, joins, decides, drops, fallback, told } = yield* texting;
    yield* drops;
    yield* session.hear({ id: "u2", text: "send it to Sam", final: true, typed: false });
    yield* fallback({ actions: clearly() });
    assert.deepStrictEqual(yield* told, [GIVEN]);
    yield* Queue.offerAll(threadEvents, [
      { kind: "run", threadId: TEXTING, runId: RunId.make("run:1"), status: "completed" },
      { kind: "started", threadId: TEXTING, own: false },
      { kind: "run", threadId: TEXTING, runId: RunId.make("run:1"), status: "completed" },
    ]);
    yield* session.hear({ id: "u3", text: "what's the weather", final: true, typed: false });
    yield* fallback({ actions: [] });
    yield* joins("c2");
    yield* decides("c2", "d1", 0, ...clearly());
    assert.deepStrictEqual(yield* told, []);
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.isTrue(approval !== undefined && approval.approved === undefined);
  }).pipe(Effect.scoped),
);

it.effect("a yes said while Tandem slept approves nothing after it wakes either", () =>
  Effect.gen(function* () {
    const { hears, decides, frame, step, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "go to sleep", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, { kind: "listen", state: "sleeping" });
    yield* frame("c1", { type: "wake" });
    const older = { ...yes(), words: "go to sleep" } as TandemAction;
    yield* decides("c1", "d4", 4, older);
    assert.deepStrictEqual(yield* told, []);
    yield* hears("c1", 6, "Tandem", { utterance: 3, final: true });
    yield* decides("c1", "d5", 5, older);
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* step(), "refused");
    yield* hears("c1", 7, "Tandem yes", { utterance: 3, final: true });
    yield* decides("c1", "d6", 7, yes());
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

it.effect("goes to the fallback when the call decides nothing about a refused step", () =>
  Effect.gen(function* () {
    const { session, line, news, reads, step } = yield* texting;
    yield* step();
    yield* none(reads);
    yield* TestClock.adjust("20 seconds");
    assert.deepStrictEqual(yield* line("close"), { callId: "c1", close: true });
    yield* Queue.take(reads);
    const told = yield* Queue.takeAll(news);
    assert.isTrue(told.some((text) => text.includes("has no approval")));
    assert.strictEqual((yield* session.board).path, "fallback");
  }).pipe(Effect.scoped),
);

it.effect.each(["call", "fallback"] as const)(
  "a decision that waited behind Stop does nothing after it: the %s",
  (path) =>
    Effect.gen(function* () {
      const { session, hears, decides, fallback, judged, verdict } = yield* texting;
      const decided = yield* Deferred.make<void>();
      yield* Ref.set(verdict, Deferred.await(decided));
      // Typed, and judging it holds the board.
      yield* session.hear({ id: "typed:1", text: "Alex", final: true, typed: true });
      yield* fallback({ actions: [{ kind: "steer", bubbleId: "b1", text: "Text Alex" }] }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Queue.take(judged);
      yield* hears("c1", 2, "mail Kim", { utterance: 2 });
      const stopped = yield* session.stop.pipe(Effect.forkChild({ startImmediately: true }));
      const late = start("Mail Kim");
      yield* path === "call"
        ? decides("c1", "d2", 2, late)
        : Effect.forkChild(fallback({ actions: [late] }), { startImmediately: true });
      yield* Deferred.succeed(decided, undefined);
      yield* Fiber.join(stopped);
      yield* TestClock.adjust("1 milli");
      const { bubbles } = yield* session.board;
      assert.deepStrictEqual(
        bubbles.map(({ goal, status }) => [goal, status]),
        [["Text Sam", "Stopped"]],
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "tells the call about a refused step and one that is ready, and the fallback after it",
  () =>
    Effect.gen(function* () {
      const { session, drops, news, reads, report, step } = yield* texting;
      assert.strictEqual(yield* step(), "refused");
      assert.include((yield* report).text, "has no approval");
      yield* session.reported(TEXTING, "The text to Sam is ready.");
      assert.include((yield* report).text, "The text to Sam is ready.");
      yield* none(reads);

      // It ended before it decided on either.
      yield* drops;
      yield* Queue.take(reads);
      const handed = yield* Queue.takeAll(news);
      assert.isTrue(handed.some((text) => text.includes("has no approval")));
      assert.isTrue(handed.some((text) => text.includes("is ready")));
    }).pipe(Effect.scoped),
);

it.effect("asks nobody again about a refused step the call has dealt with", () =>
  Effect.gen(function* () {
    const { decides, drops, news, reads, step } = yield* texting;
    yield* step();
    yield* decides("c1", "d2", 1, ask());
    yield* TestClock.adjust("1 milli");
    yield* drops;
    yield* none(reads);
    yield* none(news);
  }).pipe(Effect.scoped),
);

it.effect("a refused step that the call leaves open ends as a question", () =>
  Effect.gen(function* () {
    const { session, decides, drops, hears, news, reads, step } = yield* texting;
    yield* hears("c1", 2, "and then", { utterance: 2 });
    yield* step();
    const question = Effect.map(session.board, ({ bubbles }) => bubbles[0]?.approval);
    // This one is on words from before the step was refused.
    yield* decides("c1", "d2", 1, { kind: "keep" });
    assert.isUndefined(yield* question);
    yield* decides("c1", "d3", 2, { kind: "keep" });
    assert.deepInclude(yield* question, { action: "send", what: "Running late", to: "Text Sam" });
    // The board shows it, so nobody else is asked.
    yield* drops;
    yield* Queue.clear(reads);
    assert.isFalse((yield* Queue.clear(news)).some((text) => text.includes("has no approval")));
  }).pipe(Effect.scoped),
);

it.effect("asks the fallback about a refused step while the call's microphone is off", () =>
  Effect.gen(function* () {
    const { session, news, step } = yield* texting;
    yield* session.listens("off");
    yield* step();
    const told = yield* Queue.takeAll(news);
    assert.isTrue(told.some((text) => text.includes("has no approval")));
  }).pipe(Effect.scoped),
);

it.effect("asks nobody about a refused step after Stop, until the call puts it back to work", () =>
  Effect.gen(function* () {
    const { session, hears, decides, news, report, step } = yield* texting;
    yield* session.stop;
    yield* step();
    yield* none(news);
    assert.include((yield* report).text, "pressed Stop");
    yield* hears("c1", 2, "keep going", { utterance: 2 });
    yield* decides("c1", "d2", 2, { kind: "add", bubbleId: "b1", text: "Keep going" });
    yield* step();
    assert.include((yield* report).text, "has no approval");
  }).pipe(Effect.scoped),
);

it.effect("one yes lets one of two bubbles take the same step, and the other asks", () =>
  Effect.gen(function* () {
    const { session, launched, decides, step, approvals } = yield* texting;
    const other = ThreadId.make("thread:Tell Sam");
    yield* decides("c1", "d2", 1, ...clearly(undefined, "text Sam"), {
      kind: "start",
      goal: "Tell Sam",
      clear: { ...SEND_SAM, words: "text Sam" },
    });
    yield* Queue.take(launched);
    yield* session.boards.pipe(
      Stream.filter(({ bubbles }) => bubbles[1]?.threadId === other),
      Stream.runHead,
    );
    const also = approvals.check({
      threadId: other,
      action: "send",
      tool: "t3_messaging_send",
      input: {},
    });
    yield* TestClock.adjust("1 milli");
    assert.deepStrictEqual(yield* Effect.all([step(), also, step()]), [
      "approved",
      "refused",
      "approved",
    ]);
    // The same words again are no new yes, so this one is the user's to answer.
    yield* decides(
      "c1",
      "d3",
      1,
      { kind: "approve", bubbleId: "b2", ...SEND_SAM },
      { kind: "approved", bubbleId: "b2", via: "instruction", words: "text Sam" },
    );
    const { approval } = (yield* session.board).bubbles[1]!;
    assert.include(approval, SEND_SAM);
    assert.isUndefined(approval?.approved);
    assert.strictEqual(yield* also, "refused");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { words: "tell Sam I'm running late", answer: "approved" },
  { words: "send Sam the invoice", answer: "refused" },
  // Heard once more, under another id, it is still what the first one was sent on.
  { words: "send Sam the invoice", again: true, answer: "refused" },
  { words: undefined, answer: "refused" },
])(
  "one bubble's send uses up the words it was approved by, not another request for Sam: %o",
  ({ words, again, answer }) =>
    Effect.gen(function* () {
      const { session, launched, hears, decides, step, approvals } = yield* texting;
      const invoice = { ...SEND_SAM, what: "The invoice" };
      const late = ThreadId.make("thread:Tell Sam");
      yield* hears("c1", 2, "send Sam the invoice", { utterance: 2, final: true });
      yield* decides(
        "c1",
        "d2",
        2,
        { kind: "approve", bubbleId: "b1", ...invoice },
        {
          kind: "approved",
          bubbleId: "b1",
          via: "instruction",
          words: "send Sam the invoice",
        },
      );
      yield* TestClock.adjust("8 seconds");
      const next = again === true ? "send Sam the invoice" : "and tell Sam I'm running late";
      yield* hears("c1", 3, next, { utterance: 3, final: true });
      const approve: TandemAction = { kind: "approve", bubbleId: "b2", ...SEND_SAM };
      const approved: TandemAction = {
        kind: "approved",
        bubbleId: "b2",
        via: "instruction",
        ...(words && { words }),
      };
      yield* decides("c1", "d3", 3, start("Tell Sam"));
      yield* Queue.take(launched);
      yield* session.boards.pipe(
        Stream.filter(({ bubbles }) => bubbles[1]?.threadId === late),
        Stream.runHead,
      );
      const also = approvals.check({
        threadId: late,
        action: "send",
        tool: "t3_messaging_send",
        input: {},
      });
      if (answer === "approved") {
        // Whether the approval came before the other send or after it.
        yield* decides("c1", "d4", 3, approve, approved);
        assert.strictEqual(yield* step(), "approved");
        assert.strictEqual(yield* also, "approved");
        return;
      }
      assert.strictEqual(yield* step(), "approved");
      yield* decides("c1", "d4", 3, approve, approved);
      assert.isUndefined((yield* session.board).bubbles[1]!.approval?.approved);
      assert.strictEqual(yield* also, "refused");
    }).pipe(Effect.scoped),
);

it.effect(
  "a request that was said before another bubble's send can still be approved after it",
  () =>
    Effect.gen(function* () {
      const { hears, decides, step, told } = yield* texting;
      yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
      yield* hears("c1", 3, "and tell Sam I'm late", { utterance: 3, final: true });
      const quoting = (what: string, words: string): ReadonlyArray<TandemAction> => [
        { kind: "approve", bubbleId: "b1", ...SEND_SAM, what },
        { kind: "approved", bubbleId: "b1", via: "instruction", words },
      ];
      yield* decides("c1", "d2", 3, ...quoting("The invoice", "send it to Sam"));
      assert.strictEqual(yield* step(), "approved");
      assert.lengthOf(yield* told, 1);
      yield* decides("c1", "d3", 3, ...quoting("Running late", "tell Sam I'm late"));
      assert.deepStrictEqual(yield* told, [GIVEN]);
    }).pipe(Effect.scoped),
);

it.effect("a spoken yes uses up the request it answered, also for other content", () =>
  Effect.gen(function* () {
    const { hears, decides, step, told } = yield* texting;
    yield* hears("c1", 2, "maybe send it to Sam", { utterance: 2, final: true });
    yield* decides("c1", "d2", 2, ask("The invoice"));
    yield* hears("c1", 3, "yes", { utterance: 3, final: true });
    yield* decides("c1", "d3", 3, yes());
    assert.lengthOf(yield* told, 1);
    assert.strictEqual(yield* step(), "approved");
    yield* decides("c1", "d4", 3, ask("The March invoice"), {
      kind: "approved",
      bubbleId: "b1",
      via: "instruction",
      words: "send it to Sam",
    });
    assert.deepStrictEqual(yield* told, []);
  }).pipe(Effect.scoped),
);

it.effect("a typed yes counts at once, whatever the call is still hearing", () =>
  Effect.gen(function* () {
    const { session, hears, decides, fallback, told } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "hmm what else", { utterance: 2 });
    yield* session.hear({ id: "typed:1", text: "yes", final: true, typed: true });
    yield* hears("c1", 3, "so what else", { utterance: 2 });
    yield* fallback({ actions: [yes()] });
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

const STEPS = {
  send: { ...SEND_SAM, question: "Send Running late to Sam?" },
  delete: {
    action: "delete",
    what: "the old report",
    to: "The Hub",
    question: "Delete the old report (The Hub)?",
  },
  buy: {
    action: "buy",
    what: "two train tickets",
    to: "Amtrak",
    question: "Buy two train tickets from Amtrak?",
  },
} as const;
const labelled = (via: "spoken-yes" | "instruction") =>
  ({ kind: "approved", bubbleId: "b1", via, words: "yes" }) as const;

it.effect.each(
  (["send", "delete", "buy"] as const).flatMap((action) =>
    (["spoken-yes", "instruction"] as const).map((via) => ({ action, via })),
  ),
)("a yes from the call does a step that waits only if it was meant: $action, $via", (one) =>
  Effect.gen(function* () {
    const { action, via } = one;
    const { question, ...step } = STEPS[action];
    const { hears, decides, told, meant, meantAsked, session, approvals } = yield* texting;
    const may = approvals.check({ threadId: TEXTING, action, tool: "tool", input: {} });
    const waits = Effect.map(session.board, ({ bubbles }) => {
      const { approval } = bubbles[0]!;
      return approval?.what === step.what && approval.approved === undefined;
    });
    yield* decides("c1", "d2", 1, { kind: "approve", bubbleId: "b1", ...step });
    // For somebody else, though the call takes it for a yes.
    yield* Ref.set(meant, Effect.succeed("Dinner, told to a partner.\n**Other.**"));
    yield* hears("c1", 2, "yes", { utterance: 2, settled: 1 });
    yield* decides("c1", "d3", 2, labelled(via));
    assert.strictEqual(yield* Queue.size(meantAsked), 0);
    yield* hears("c1", 3, "yes honey dinner at six", { utterance: 2, final: true });
    yield* decides("c1", "d4", 3, labelled(via));
    assert.deepStrictEqual(yield* Queue.takeAll(meantAsked), [
      `Tandem asked: "${question}"\nThe microphone heard: "yes honey dinner at six"`,
    ]);
    // The same sentence is not asked about twice.
    yield* decides("c1", "d5", 3, labelled(via));
    assert.strictEqual(yield* Queue.size(meantAsked), 0);
    assert.deepStrictEqual(yield* told, []);
    assert.isTrue(yield* waits);
    assert.strictEqual(yield* may, "refused");
    // Nobody can say, so it waits on, and those words can still count.
    for (const none of [
      Effect.succeed("Hard to say."),
      Effect.fail(new TextGenerationError({ operation: "unsavedChat", detail: "Limit." })),
    ]) {
      yield* Ref.set(meant, none);
      yield* hears("c1", 4, "yes", { utterance: 3, final: true });
      yield* decides("c1", "d6", 4, labelled(via));
      assert.strictEqual(yield* Queue.size(meantAsked), 1);
      yield* Queue.clear(meantAsked);
      assert.deepStrictEqual(yield* told, []);
      assert.isTrue(yield* waits);
    }
    yield* Ref.set(meant, Effect.succeed("Nothing after it.\nyes"));
    yield* decides("c1", "d7", 4, labelled(via));
    assert.lengthOf(yield* told, 1);
    assert.strictEqual(yield* may, "approved");
  }).pipe(Effect.scoped),
);

it.effect.each(["stopped", "rewritten", "declined", "never answered", "talked on"] as const)(
  "a yes that is still being asked about: %s",
  (then) =>
    Effect.gen(function* () {
      const made = yield* texting;
      const { hears, decides, told, meant, meantAsked, session, approvals, drops } = made;
      const says = yield* Deferred.make<string>();
      yield* Ref.set(meant, Deferred.await(says));
      yield* decides("c1", "d2", 1, ask());
      yield* hears("c1", 2, "yes", { utterance: 2, final: true });
      yield* decides("c1", "d3", 2, yes());
      assert.strictEqual(yield* Queue.size(meantAsked), 1);
      const { approval } = (yield* session.board).bubbles[0]!;
      assert.isUndefined(approval!.approved);
      // The question holds nothing up.
      yield* hears("c1", 3, "what's the weather", { utterance: 3, final: true });
      yield* decides("c1", "d4", 3, { kind: "keep" });
      if (then === "stopped") yield* session.stop;
      if (then === "declined") yield* approvals.declined(approval!.id);
      if (then === "rewritten") {
        yield* drops;
        yield* session.hear({ id: "c1:2", text: "yesterday", final: true, typed: false });
      }
      yield* Queue.clear(made.sent);
      if (then !== "never answered") yield* Deferred.succeed(says, "yes");
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* told, then === "talked on" ? [GIVEN] : []);
      if (then === "never answered") {
        assert.isDefined((yield* session.board).bubbles[0]!.approval);
      }
    }).pipe(Effect.scoped),
);

it.effect("a clear instruction from the call for a new step isn't asked about", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meantAsked } = yield* texting;
    yield* hears("c1", 2, "send it to Sam", { utterance: 2, final: true });
    yield* decides("c1", "d2", 2, ...clearly());
    assert.deepStrictEqual(yield* told, [GIVEN]);
    assert.strictEqual(yield* Queue.size(meantAsked), 0);
  }).pipe(Effect.scoped),
);

it.effect.each(["not yes", "He planned it yesterday.", "Dinner.\nyes, honey", "yes or other"])(
  "an answer that is not exactly yes approves nothing: %s",
  (text) =>
    Effect.gen(function* () {
      const { hears, decides, told, meant } = yield* texting;
      yield* decides("c1", "d2", 1, ask());
      yield* Ref.set(meant, Effect.succeed(text));
      yield* hears("c1", 2, "yes", { utterance: 2, final: true });
      yield* decides("c1", "d3", 2, yes());
      assert.deepStrictEqual(yield* told, []);
      yield* Ref.set(meant, Effect.succeed("The text, told to Tandem.\n**Yes.**\n"));
      yield* decides("c1", "d4", 2, yes());
      assert.deepStrictEqual(yield* told, [GIVEN]);
    }).pipe(Effect.scoped),
);

const NOT_MEANT = Effect.succeed("Dinner, told to a partner.\nother");

it.effect("a yes in a slip for a step that waits is asked about once its sentence ends", () =>
  Effect.gen(function* () {
    const made = yield* texting;
    const { hears, told, meant, meantAsked } = made;
    const clear = { ...SEND_SAM, words: "text Sam" };
    const slip = (id: string, rev: number, words: string) =>
      made
        .frame("c1", {
          type: "decision",
          decision: {
            id,
            heard: { rev, settled: 0, tentative: false, audioMs: rev * 100 },
            actions: [],
            slip: { action: "Send", target: "Sam", status: "Texting", clear: { ...clear, words } },
          },
        } as never)
        .pipe(Effect.andThen(TestClock.adjust("1 milli")));
    yield* slip("d2", 1, "words nobody said");
    yield* Queue.clear(meantAsked);
    yield* told;
    yield* Ref.set(meant, NOT_MEANT);
    yield* hears("c1", 2, "yes", { utterance: 2, settled: 1 });
    yield* slip("d3", 2, "yes");
    assert.deepStrictEqual(yield* told, []);
    assert.strictEqual(yield* Queue.size(meantAsked), 0);
    yield* hears("c1", 3, "yes honey dinner at six", { utterance: 2, final: true });
    yield* slip("d4", 3, "yes");
    assert.strictEqual(yield* Queue.size(meantAsked), 1);
    assert.deepStrictEqual(yield* told, []);
  }).pipe(Effect.scoped),
);

it.effect("a sentence that goes on while it is asked about is asked about again", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked } = yield* texting;
    const says = yield* Deferred.make<string>();
    yield* Ref.set(meant, Deferred.await(says));
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    assert.include(yield* Queue.take(meantAsked), 'heard: "yes"');
    yield* Ref.set(meant, NOT_MEANT);
    yield* hears("c1", 3, "yes honey dinner at six", { utterance: 2, final: true });
    yield* decides("c1", "d4", 3, { kind: "keep" });
    yield* Deferred.succeed(says, "yes");
    yield* TestClock.adjust("1 milli");
    assert.include(yield* Queue.take(meantAsked), "yes honey dinner at six");
    assert.deepStrictEqual(yield* told, []);
  }).pipe(Effect.scoped),
);

it.effect("a yes taken back in a new sentence before the answer comes sends nothing", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked } = yield* texting;
    const says = yield* Deferred.make<string>();
    yield* Ref.set(meant, Deferred.await(says));
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    yield* Queue.clear(meantAsked);
    yield* Ref.set(meant, NOT_MEANT);
    yield* hears("c1", 3, "actually no", { utterance: 3 });
    yield* Deferred.succeed(says, "yes");
    yield* TestClock.adjust("1 milli");
    assert.include(yield* Queue.take(meantAsked), 'heard: "yes actually no"');
    assert.deepStrictEqual(yield* told, []);
  }).pipe(Effect.scoped),
);

it.effect.each(["pops the bubble", "starts beside it"] as const)(
  "a yes that lands in a new bubble is asked about too: the call %s",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, meant, meantAsked, launched, session } = yield* texting;
      yield* decides("c1", "d2", 1, ask());
      yield* Ref.set(meant, NOT_MEANT);
      yield* hears("c1", 2, "yes honey dinner at six", { utterance: 2, final: true });
      const clear = { ...SEND_SAM, words: "yes" };
      yield* how === "pops the bubble"
        ? decides(
            "c1",
            "d3",
            2,
            { kind: "pop", bubbleId: "b1" },
            { kind: "start", goal: "Tell Sam", clear },
          )
        : decides("c1", "d3", 2, { kind: "start", goal: "Tell Sam", clear });
      yield* Queue.take(launched);
      assert.strictEqual(yield* Queue.size(meantAsked), 1);
      const { bubbles } = yield* session.board;
      assert.isUndefined(bubbles.at(-1)!.approval?.approved);
    }).pipe(Effect.scoped),
);

it.effect.each(["the call pops it", "the user declines it"] as const)(
  "a yes said while a step waited is asked about in a later bubble: %s",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, told, meant, meantAsked, launched, session, approvals } =
        yield* texting;
      yield* decides("c1", "d2", 1, ask());
      yield* Ref.set(meant, NOT_MEANT);
      yield* hears("c1", 2, "yes honey dinner at six", { utterance: 2, final: true });
      const { approval } = (yield* session.board).bubbles[0]!;
      if (how === "the call pops it")
        yield* decides("c1", "d3", 2, { kind: "pop", bubbleId: "b1" });
      else yield* approvals.declined(approval!.id);
      yield* TestClock.adjust("1 second");
      const clear = { ...SEND_SAM, words: "yes" };
      yield* decides("c1", "d4", 2, { kind: "start", goal: "Tell Sam", clear });
      yield* Queue.take(launched);
      // Their No came after it, so it is no answer to anything any more.
      assert.strictEqual(yield* Queue.size(meantAsked), how === "the call pops it" ? 1 : 0);
      assert.deepStrictEqual(yield* told, []);
      assert.isUndefined((yield* session.board).bubbles.at(-1)!.approval?.approved);
    }).pipe(Effect.scoped),
);

it.effect("a yes said before a No on the card, and heard after it, is no answer", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked, launched, session, approvals } =
      yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* Ref.set(meant, NOT_MEANT);
    yield* TestClock.adjust("2 seconds");
    yield* approvals.declined((yield* session.board).bubbles[0]!.approval!.id);
    yield* TestClock.adjust("500 millis");
    const heard = { utterance: 2, final: true, quietMs: 800 };
    yield* hears("c1", 2, "yes honey dinner at six", heard);
    const clear = { ...SEND_SAM, words: "yes" };
    yield* decides("c1", "d3", 2, { kind: "start", goal: "Tell Sam", clear });
    yield* Queue.take(launched);
    assert.strictEqual(yield* Queue.size(meantAsked), 0);
    assert.deepStrictEqual(yield* told, []);
    assert.isUndefined((yield* session.board).bubbles.at(-1)!.approval?.approved);
  }).pipe(Effect.scoped),
);

it.effect("words kept for a question that never ends approve no later step", () =>
  Effect.gen(function* () {
    const { hears, decides, meant, launched, session } = yield* texting;
    yield* Ref.set(meant, Effect.never);
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    for (let rev = 3; rev < 43; rev++) {
      yield* hears("c1", rev, `sentence ${rev}`, { utterance: rev, final: true });
      yield* decides("c1", `k${rev}`, rev, { kind: "keep" });
      yield* TestClock.adjust("1 second");
    }
    const clear = {
      action: "delete",
      what: "the old report",
      to: "The Hub",
      words: "yes",
    } as const;
    yield* decides("c1", "d4", 42, { kind: "start", goal: "Delete the report", clear });
    yield* Queue.take(launched);
    const { approval } = (yield* session.board).bubbles.at(-1)!;
    assert.strictEqual(approval?.what, "the old report");
    assert.isUndefined(approval?.approved);
  }).pipe(Effect.scoped),
);

it.effect("a yes whose question crashed can be given again", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant } = yield* texting;
    yield* Ref.set(meant, Effect.die("crashed"));
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    assert.deepStrictEqual(yield* told, []);
    yield* Ref.set(meant, Effect.succeed("yes"));
    yield* decides("c1", "d4", 2, yes());
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

it.effect.each(["crashes", "gives an unreadable answer"] as const)(
  "a yes whose question %s approves no other step",
  (how) =>
    Effect.gen(function* () {
      const { hears, decides, told, meant, drops, fallback, session, launched } = yield* texting;
      yield* Ref.set(meant, how === "crashes" ? Effect.die("crashed") : Effect.succeed("Hm."));
      yield* decides("c1", "d2", 1, ask());
      yield* hears("c1", 2, "yes", { utterance: 2, final: true });
      yield* decides("c1", "d3", 2, yes());
      yield* drops;
      const kim = { ...SEND_SAM, to: "Kim", bubbleId: "b2" };
      yield* fallback({ actions: [start("Text Kim"), { ...kim, kind: "approve" }] });
      yield* Queue.take(launched);
      const again = (bubbleId: string) =>
        fallback({ actions: [{ kind: "approved", bubbleId, via: "instruction", words: "yes" }] });
      yield* again("b2");
      yield* fallback({ actions: [yes("b2")] });
      assert.deepStrictEqual(yield* told, []);
      assert.isUndefined((yield* session.board).bubbles[1]!.approval?.approved);
      // The step it answered can still have it.
      yield* again("b1");
      assert.deepStrictEqual(yield* told, [GIVEN]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  { when: "before it was open", card: true, quietMs: 800, counts: false },
  { when: "before it was open, with no card", card: false, quietMs: 800, counts: false },
  { when: "just before its card", card: true, quietMs: 400, counts: true },
  { when: "after its card", card: true, quietMs: 0, counts: true },
])("a yes answers only a question that was open: $when", ({ card, quietMs, counts }) =>
  Effect.gen(function* () {
    const { hears, decides, told, meantAsked, approvals, session } = yield* texting;
    yield* TestClock.adjust("10 seconds");
    yield* decides("c1", "d2", 1, ask());
    const { id } = (yield* session.board).bubbles[0]!.approval!;
    yield* TestClock.adjust("300 millis");
    if (card) yield* approvals.shown(id, 1);
    yield* TestClock.adjust("200 millis");
    yield* hears("c1", 200, "yes", { utterance: 2, final: true, quietMs });
    yield* decides("c1", "d3", 200, yes());
    yield* decides("c1", "d4", 200, yes());
    assert.strictEqual(yield* Queue.size(meantAsked), counts ? 1 : 0);
    assert.deepStrictEqual(yield* told, counts ? [GIVEN] : []);
    if (counts) return;
    assert.strictEqual((yield* session.board).bubbles[0]!.approval?.id, id);
    yield* hears("c1", 201, "yes", { utterance: 3, final: true });
    yield* decides("c1", "d5", 201, yes());
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

it.effect("a yes for a question that was then closed doesn't answer the one behind it", () =>
  Effect.gen(function* () {
    const { hears, decides, told, approvals, session } = yield* texting;
    yield* TestClock.adjust("10 seconds");
    yield* decides("c1", "d2", 1, ask(), {
      ...SEND_SAM,
      kind: "approve",
      bubbleId: "b1",
      to: "Kim",
    });
    const question = Effect.map(session.board, ({ bubbles }) => bubbles[0]!.approval!);
    assert.strictEqual((yield* question).to, "Sam");
    yield* TestClock.adjust("1 second");
    yield* hears("c1", 200, "yes", { utterance: 2, final: true });
    yield* TestClock.adjust("100 millis");
    yield* approvals.declined((yield* question).id);
    assert.strictEqual((yield* question).to, "Kim");
    yield* decides("c1", "d3", 200, yes());
    assert.deepStrictEqual(yield* told, []);
    yield* hears("c1", 201, "yes", { utterance: 3, final: true });
    yield* decides("c1", "d4", 201, yes());
    assert.include((yield* told).join(), "send (Kim)");
  }).pipe(Effect.scoped),
);

it.effect("a yes to part of a question reaches the bubble in the user's words", () =>
  Effect.gen(function* () {
    const { hears, decides, told, approvals, session } = yield* texting;
    yield* decides("c1", "d2", 1, { ...SEND_SAM, kind: "approve", bubbleId: "b1", to: "Sam, Kim" });
    yield* approvals.shown((yield* session.board).bubbles[0]!.approval!.id, 1);
    yield* hears("c1", 2, "Yes, send the one to Sam.", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, ask(), yes());
    const text = (yield* told).join("\n");
    assert.include(text, "send (Sam, Kim): Running late");
    assert.include(text, "Yes, send the one to Sam.");
    assert.include(text, "changed since to: send (Sam): Running late");
  }).pipe(Effect.scoped),
);

it.effect("another message refused while a yes is asked about is asked about too", () =>
  Effect.gen(function* () {
    const { hears, decides, meant, meantAsked, approvals, session, report } = yield* texting;
    const tries = (personId: string, text: string) =>
      approvals.check({
        threadId: TEXTING,
        action: "send",
        tool: "t3_messaging_send",
        input: { personId, text },
      });
    const question = Effect.map(session.board, ({ bubbles }) => bubbles[0]!.approval!);
    yield* tries("sam", "Running late");
    yield* report;
    yield* decides("c1", "d2", 1, { kind: "keep" });
    yield* Ref.set(meant, Effect.never);
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    yield* Queue.take(meantAsked);
    // The same message again is the one that is asked about.
    assert.strictEqual(yield* tries("sam", "Running late"), "refused");
    assert.strictEqual(yield* tries("kim", "The budget is approved"), "refused");
    assert.include((yield* report).text, "The budget is approved");
    yield* decides("c1", "d4", 2, { kind: "keep" });
    const { id, what } = yield* question;
    assert.strictEqual(what, "Running late");
    yield* approvals.declined(id);
    assert.strictEqual((yield* question).what, "The budget is approved");
  }).pipe(Effect.scoped),
);

it.effect("a yes is asked about again when its bubble is merged meanwhile", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked, launched } = yield* texting;
    yield* decides("c1", "d2", 1, start("Find the invoice"), ask());
    yield* Queue.take(launched);
    yield* Ref.set(meant, Effect.never);
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    yield* Queue.take(meantAsked);
    yield* Ref.set(meant, Effect.succeed("yes"));
    yield* decides("c1", "d4", 2, { kind: "merge", from: "b1", into: "b2" });
    yield* Queue.take(meantAsked);
    assert.include((yield* told).join("\n"), GIVEN);
  }).pipe(Effect.scoped),
);

it.effect("a yes that wasn't meant on the call stays none when the fallback reads it", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked, drops, fallback, session } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* Ref.set(meant, NOT_MEANT);
    yield* hears("c1", 2, "yes honey dinner at six", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    assert.strictEqual(yield* Queue.size(meantAsked), 1);
    yield* drops;
    yield* fallback({ actions: [labelled("instruction")] });
    assert.deepStrictEqual(yield* told, []);
    assert.isUndefined((yield* session.board).bubbles[0]!.approval?.approved);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { after: "and so on", sends: true },
  { after: "actually no", sends: false },
])("a yes outlives a minute of steady talk, unless it holds a no: $after", ({ after, sends }) =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, meantAsked } = yield* texting;
    const out = yield* Ref.make({ now: 0, most: 0 });
    yield* Ref.set(
      meant,
      Ref.update(out, ({ now, most }) => ({ now: now + 1, most: Math.max(most, now + 1) })).pipe(
        Effect.andThen(Effect.sleep("800 millis")),
        Effect.andThen(Queue.takeAll(meantAsked)),
        Effect.tap(() => Ref.update(out, (all) => ({ ...all, now: all.now - 1 }))),
        Effect.map((asked) => {
          const text = asked.at(-1)!;
          return text.includes('heard: "yes') && !text.includes("actually no") ? "yes" : "other";
        }),
      ),
    );
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    for (let index = 0; index < 120; index++) {
      const text = index === 20 ? after : `sentence ${index}`;
      const rev = index + 3;
      yield* hears("c1", rev, text, { utterance: rev, final: true });
      yield* decides("c1", `k${index}`, rev, { kind: "keep" });
      yield* TestClock.adjust("500 millis");
    }
    yield* TestClock.adjust("5 seconds");
    assert.deepStrictEqual(yield* told, sends ? [GIVEN] : []);
    assert.strictEqual((yield* Ref.get(out)).most, 1);
  }).pipe(Effect.scoped),
);

it.effect("a step corrected while its yes is asked about is not sent as it was", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant, session } = yield* texting;
    const says = yield* Deferred.make<string>();
    yield* Ref.set(meant, Deferred.await(says));
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, yes());
    yield* hears("c1", 3, "no make that Kim", { utterance: 3, final: true });
    yield* decides("c1", "d4", 3, { kind: "approve", bubbleId: "b1", ...SEND_SAM, to: "Kim" });
    yield* Deferred.succeed(says, "yes");
    yield* TestClock.adjust("1 milli");
    assert.deepStrictEqual(yield* told, []);
    const { approval } = (yield* session.board).bubbles[0]!;
    assert.strictEqual(approval?.to, "Kim");
    assert.isUndefined(approval?.approved);
  }).pipe(Effect.scoped),
);

it.effect("a chat that ended before the question is replaced by a fresh one", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* hears("c1", 2, "yes", { utterance: 2, final: true });
    const tries = yield* Ref.make(0);
    yield* Ref.set(
      meant,
      Ref.updateAndGet(tries, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 1
            ? Effect.fail(new TextGenerationError({ operation: "unsavedChat", detail: "Ended." }))
            : Effect.succeed("yes"),
        ),
      ),
    );
    yield* decides("c1", "d3", 2, yes());
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

it.effect("a yes counts after another was not meant and its sentence got shorter", () =>
  Effect.gen(function* () {
    const { hears, decides, told, meant } = yield* texting;
    yield* decides("c1", "d2", 1, ask());
    yield* Ref.set(meant, NOT_MEANT);
    yield* hears("c1", 2, "well okay then yes", { utterance: 2, final: true });
    yield* decides("c1", "d3", 2, { ...yes(), words: "yes" } as TandemAction);
    assert.deepStrictEqual(yield* told, []);
    yield* Ref.set(meant, Effect.succeed("yes"));
    yield* hears("c1", 3, "okay", { utterance: 2, final: true });
    yield* hears("c1", 4, "yes", { utterance: 3, final: true });
    yield* decides("c1", "d4", 4, yes());
    assert.deepStrictEqual(yield* told, [GIVEN]);
  }).pipe(Effect.scoped),
);

it("mentions problem reports in the live rules only while they are on", () => {
  assert.notInclude(TandemRules.orchestratorRules(false), "Report a problem");
  for (const rules of [TandemRules.orchestratorRules, TandemRules.fallbackInstructions]) {
    assert.lengthOf(rules(true).split(TandemRules.REPORTS_ARE_FOR_TANDEM), 2);
    assert.strictEqual(rules(true).replace(TandemRules.REPORTS_ARE_FOR_TANDEM, ""), rules(false));
  }
});

it.effect("records a call from being asked for to its end, and how fast it decided", () => {
  const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
  return Effect.gen(function* () {
    const { call, grants, joins, hears, decides } = yield* makeSession;
    yield* joins("c1");
    yield* hears("c1", 1, "open the dashboard", { quietMs: 300 });
    yield* TestClock.adjust("200 millis");
    yield* decides("c1", "d1", 1, start("Open the dashboard"));
    yield* TestClock.adjust("1 second");
    yield* Queue.offer(grants, { granted: false, reason: "busy" });
    yield* call.take({ callId: "c1", state: "ended", reason: "It said: text Alex" });
    yield* TestClock.adjust("1 second");
    const of = (event: string) =>
      events.filter((one) => one.event === event).map(({ properties }) => properties);
    assert.deepStrictEqual(of("tandem.call.asked"), [
      { granted: true, ms: 0 },
      { granted: false, reason: "busy", ms: 0 },
    ]);
    assert.deepStrictEqual(of("tandem.decision"), [
      { source: "call", outcome: "decided", ms: 200, sinceSpeechMs: 500 },
    ]);
    assert.deepStrictEqual(of("tandem.call.ended"), [
      { reason: "dropped", live: true, durationMs: 1_201 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(TandemTelemetry.layerTest(events)));
});
