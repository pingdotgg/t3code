import { assert } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemSessionLogEntry } from "@t3tools/contracts/tandemSession";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import type { AskPacket } from "./TandemRules.ts";
import * as TandemQueue from "./TandemQueue.ts";
import type * as TandemReading from "./TandemReading.ts";
import * as TandemSession from "./TandemSession.ts";
import * as TandemSessionLog from "./TandemSessionLog.ts";
import * as TandemSessionPill from "./TandemSessionPill.ts";

export const THREAD = ThreadId.make("thread:bubble");

/** The pill's own thread. */
export const PILL_THREAD = ThreadId.make("thread:pill");

export const said = (text: string, final = false) => ({ id: "u1", text, final, typed: false });

/** A session whose model, bubbles and decision engine are played by the test. */
export const makeSession = (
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
    /** A new chat of the model's asks by itself, with nothing new said. */
    const asker = yield* Deferred.make<Effect.Effect<void>>();
    const events = yield* Queue.unbounded<SourceEvent>();
    /** The source had no model when it failed, and has one now. */
    const recovered = yield* Ref.make(false);
    /** The model's chat is a new one, which knows nothing of the last. */
    const fresh = yield* Ref.make(false);
    const reads = yield* Queue.unbounded<string>();
    /** All of what the model was last asked. */
    const packet = yield* Ref.make<AskPacket | undefined>(undefined);
    const threadEvents = yield* Queue.unbounded<TandemBubbles.BubbleEvent>();
    const logged = yield* Queue.unbounded<TandemSessionLogEntry>();
    const sent = yield* Queue.unbounded<{ readonly text: string; readonly restart: boolean }>();
    const launches =
      yield* Queue.unbounded<Parameters<TandemBubbles.TandemBubbles["Service"]["launch"]>[0]>();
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
            chat: () => Effect.die("Only a yes from the call is asked about."),
            open: (situation, decide) =>
              Deferred.succeed(decider, decide).pipe(
                Effect.andThen(Deferred.succeed(asker, Effect.asVoid(situation(true)))),
                Effect.as({
                  path: "fallback" as const,
                  warm: Effect.void,
                  recovered: Ref.get(recovered),
                  changed: () =>
                    Ref.getAndSet(fresh, false).pipe(
                      Effect.flatMap(situation),
                      Effect.tap((now) => Ref.set(packet, now.packet)),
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
            Layer.provide(ServerSettings.layerTest()),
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
      asksAgain: yield* Deferred.await(asker),
      events,
      recovered,
      fresh,
      sent,
      launches,
      interrupted,
      reads,
      packet: Ref.get(packet),
      threadEvents,
      logged,
      approvals,
      queue,
    };
  }).pipe(Effect.provide(Layer.merge(TandemQueue.layer, TandemApprovals.layer)));

export const started = Effect.fnUntraced(function* (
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

/** A session behind a pill, whose thread is the test's too. */
export const withPill = Effect.gen(function* () {
  const made = yield* makeSession();
  const free = yield* Ref.make(false);
  const pill = yield* TandemSessionPill.make({
    show: () => Effect.void,
    reply: () => Effect.void,
    listen: Effect.succeed,
    mood: () => Effect.void,
    screen: Effect.succeed("Front app: Notes"),
    watch: Effect.void,
    reached: () => Effect.void,
    toThread: () => Effect.void,
    thread: { isFree: Ref.get(free), id: Effect.succeed(PILL_THREAD) },
  }).pipe(Effect.provideService(TandemSession.TandemSession, made.session));
  let rev = 0;
  const utterance = (id: string, text: string, final = true) => ({
    kind: "utterance" as const,
    id,
    rev: ++rev,
    final,
    continuation: false,
    text,
    generation: 1,
  });
  /** Whether the session took the words; what it leaves goes to the thread. */
  const says = (id: string, text: string, final = true) => pill!.take(utterance(id, text, final));
  const types = (text: string) => pill!.take({ kind: "prompt", text, generation: 2 });
  const fails = Queue.offer(made.events, { kind: "failed", reason: "no model" }).pipe(
    Effect.andThen(
      made.session.boards.pipe(
        Stream.filter(({ path }) => path === "thread"),
        Stream.runHead,
      ),
    ),
  );
  return { ...made, pill: pill!, free, utterance, says, types, fails };
});

/** The pill once its session failed, so that its words go to the thread. */
export const onThread = Effect.gen(function* () {
  const made = yield* withPill;
  yield* made.fails;
  yield* Ref.set(made.recovered, true);
  return made;
});
