/**
 * Decisions from the orchestrator on our cluster (docs/internals/26_tandem-turns-redesign.md). The
 * Mac helper holds the call's connection and its audio; this asks TruSphere for the call, tells it
 * about the board, and takes its decisions. While there is no call the fallback decides, and this
 * keeps trying to get one for as long as someone is listening.
 */
import {
  TandemCallRefusal,
  TandemCallServerFrame,
  TandemCallBubble,
  type TandemCallClientFrame,
  type TandemCallGrant,
  TANDEM_CALL_PROTOCOL,
} from "@t3tools/contracts/tandemCall";
import type {
  TandemBoard,
  TandemBubble,
  TandemListeningState,
} from "@t3tools/contracts/tandemSession";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../serverSettings.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import * as TandemCallClient from "./TandemCallClient.ts";
import type { Answer, DecisionSource, SourceEvent } from "./TandemDecisionSource.ts";
import { orchestratorRules } from "./TandemRules.ts";

/** Words worth a decision that get none within this send the session to the fallback. */
const TOO_SLOW = Duration.seconds(10);
/** A connection nobody talks to is let go after this. */
const IDLE = Duration.minutes(5);
/** The cluster can have room again at any time. */
const ASK_AGAIN = Duration.seconds(30);
/** Only the user or an admin changes these, and turning the microphone on asks at once. */
const ASK_AGAIN_LATER = Duration.minutes(5);

/** Nobody needed it any more, so the next one waits until somebody does. */
const RELEASED = "released";
const DROPPED = "dropped";
/** Whose call it was is no longer known. */
const ACCOUNT_CHANGED = "account-changed";

/** What the helper says about the call it holds. */
export const HelperCall = Schema.Struct({
  event: Schema.Literal("call"),
  /** Absent when the microphone opened and there is no connection to ask about. */
  callId: Schema.optionalKey(Schema.String),
  /**
   * `idle`: nobody is speaking, so the call can take over. `live`: it did. `ended`: the Mac hears
   * again.
   */
  state: Schema.optionalKey(Schema.Literals(["wanted", "idle", "live", "ended"])),
  reason: Schema.optionalKey(Schema.String),
  frame: Schema.optionalKey(Schema.Unknown),
});
export type HelperCall = Omit<typeof HelperCall.Type, "event">;

/** Which words of the call an utterance is, as the helper marks them. */
export const HeardByCall = Schema.Struct({
  callId: Schema.String,
  /** The version of the transcript, which the call's decisions name. */
  rev: Schema.Int,
  /** How many of the utterance's words can no longer change. */
  settled: Schema.Int,
  audioMs: Schema.Int,
});
export type HeardByCall = typeof HeardByCall.Type;

/** One line for the helper, which it reads at once, even while a batch runs. */
export type CallLine =
  | {
      readonly connect: Pick<
        Extract<TandemCallGrant, { readonly granted: true }>,
        "callId" | "endpoint" | "token"
      >;
    }
  /** Sound heard so far, and any call, were another account's. The Mac's helper keeps none. */
  | { readonly accountChanged: true }
  /** For a helper that can't hear without a call; the Mac's leaves it. */
  | { readonly refused: TandemCallRefusal }
  | { readonly callId: string; readonly hello: TandemCallClientFrame }
  | { readonly callId: string; readonly stay: true }
  | { readonly callId: string; readonly frame: TandemCallClientFrame }
  | { readonly callId: string; readonly close: true };

/** What the session decided about a microphone that is on. It never turns one on. */
export interface MicrophoneLine {
  readonly microphone: TandemListeningState;
}

/** What a new call has to know, as a connection remembers nothing. */
export interface CallStart {
  readonly screen: string | undefined;
  readonly recent: string;
}

interface Hooks {
  /** The live session is on, now and after every change. */
  readonly on: Stream.Stream<boolean>;
  readonly board: Effect.Effect<TandemBoard>;
  readonly boards: Stream.Stream<TandemBoard>;
  /** None while the fallback still has words to decide on, which the call must not take too. */
  readonly start: Effect.Effect<Option.Option<CallStart>>;
  /** From here on `start` holds nothing said so far, which was under another account. */
  readonly accountChanged: Effect.Effect<void>;
  readonly decide: (answer: Answer) => Effect.Effect<void>;
  /** A steer is on its way, so whether it is a conflict can be judged meanwhile. */
  readonly steering: (decisionId: string, bubbleId: string) => Effect.Effect<void>;
  /** Done before the next word is taken, so each word has one source. */
  readonly event: (event: SourceEvent) => Effect.Effect<void>;
}

export interface CallSource extends Pick<DecisionSource, "path" | "stop"> {
  /** The call hearing the microphone now. */
  readonly live: Effect.Effect<string | undefined>;
  /**
   * A decision on news alone would count. After Stop it has to hear something new first, as nothing
   * tells such a decision from a late one on what was said before.
   */
  readonly answers: Effect.Effect<boolean>;
  /** Whether this decision still counts: its call is live, and Stop came before what it read. */
  readonly counts: (from: NonNullable<Answer["from"]>) => Effect.Effect<boolean>;
  /** The call has to decide on what it was just told, or the fallback will. */
  readonly awaits: Effect.Effect<void>;
  readonly take: (said: HelperCall) => Effect.Effect<void>;
  readonly lines: Stream.Stream<CallLine>;
  readonly tell: (frame: TandemCallClientFrame) => Effect.Effect<void>;
  /** The board is as Stop left it, which closed every question from before. */
  readonly tellStopped: Effect.Effect<void>;
  readonly listening: (on: boolean) => Effect.Effect<void>;
  /** The session has this version of the call's words. `worth`: they need a decision. */
  readonly heard: (rev: number, worth: boolean, spokenAt?: number) => Effect.Effect<void>;
  /** The fallback has nothing left to decide on. */
  readonly settled: Effect.Effect<void>;
  /** The helper that held the connection is gone. */
  readonly gone: Effect.Effect<void>;
}

export class TandemCall extends Context.Service<
  TandemCall,
  { readonly open: (hooks: Hooks) => Effect.Effect<CallSource, never, Scope.Scope> }
>()("t3/desktopControl/TandemCallSource/TandemCall") {}

interface Call {
  readonly id: string;
  readonly grantedAt: number;
  /** Why it ended. */
  readonly ended: Deferred.Deferred<string>;
  /** The helper waits for an answer to `idle`. */
  readonly offered: boolean;
  /** What the call knows of the board; undefined until it was told. */
  readonly board: ReadonlyArray<TandemCallBubble> | undefined;
  readonly live: boolean;
  readonly rev: number;
  /** Decisions on words up to here came too late: the user stopped Tandem. */
  readonly stoppedAt: number;
  /** The newest words that need a decision, and since when the call has made none. */
  readonly waiting:
    | {
        readonly rev: number;
        readonly since: number;
        /** When the last of those words was said; undefined for news. */
        readonly spokenAt?: number | undefined;
      }
    | undefined;
}

const decodeFrame = Schema.decodeUnknownOption(TandemCallServerFrame);
const isRefusal = Schema.is(TandemCallRefusal);
const sameBubble = Schema.toEquivalence(TandemCallBubble);

const callBubble = (bubble: TandemBubble): TandemCallBubble => {
  const finding = bubble.findings.at(-1);
  return {
    id: bubble.id,
    goal: bubble.goal,
    state: bubble.state,
    ...(finding === undefined ? {} : { finding }),
    ...(bubble.approval === undefined ? {} : { approval: bubble.approval }),
  };
};

const boardChanges = (
  before: ReadonlyArray<TandemCallBubble>,
  now: ReadonlyArray<TandemCallBubble>,
) => ({
  changed: now.filter((bubble) => {
    const old = before.find(({ id }) => id === bubble.id);
    return old === undefined || !sameBubble(old, bubble);
  }),
  removed: before.flatMap(({ id }) => (now.some((bubble) => bubble.id === id) ? [] : [id])),
});

/** `drops`: how many calls dropped soon after they were asked for since one lasted, and this one. */
const againAfter = (reason: string, drops: number): Duration.Duration => {
  switch (reason) {
    case "busy":
    case "offline":
    case "slow":
    case ACCOUNT_CHANGED:
      return ASK_AGAIN;
    case "signed-out":
    case "not-enabled":
    case "revoked":
    case "unsupported-protocol":
      return ASK_AGAIN_LATER;
    default:
      return drops <= 1
        ? Duration.zero
        : Duration.min(ASK_AGAIN, Duration.seconds(2 ** Math.min(drops, 6)));
  }
};

export const make = Effect.gen(function* () {
  const client = yield* TandemCallClient.TandemCallClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const record = yield* TandemTelemetry.recorder;

  const open: TandemCall["Service"]["open"] = Effect.fn("TandemCall.open")(function* (hooks) {
    const scope = yield* Effect.scope;
    const lines = yield* Queue.unbounded<CallLine>();
    const answers = yield* Queue.unbounded<Answer>();
    const current = yield* Ref.make<Call | undefined>(undefined);
    const nudge = yield* Queue.sliding<void>(1);
    /** Whether the microphone is on. `at` starts the wait for an idle connection over. */
    const wanted = yield* SubscriptionRef.make({ on: false, at: 0 });
    const account = { bound: false, changes: 0 };
    let helpersGone = 0;
    // A hello and the board after it leave in order.
    const telling = yield* Semaphore.make(1);

    const say = (line: CallLine) => Queue.offer(lines, line).pipe(Effect.asVoid);
    const change = (id: string, next: (call: Call) => Call) =>
      Ref.update(current, (call) => (call?.id === id ? next(call) : call));
    const want = (on: boolean) => SubscriptionRef.update(wanted, (now) => ({ on, at: now.at + 1 }));

    /** The call is over for the session from here on, whatever its connection still brings. */
    const leave = Effect.fn("TandemCall.leave")(function* (id: string, reason: string) {
      const call = yield* Ref.modify(current, (now) =>
        now?.id === id ? [now, undefined] : [undefined, now],
      );
      if (call === undefined) return;
      // Whoever asks from here on asks for the next call.
      yield* Queue.clear(nudge);
      yield* Effect.logInfo("tandem.call.ended", { callId: id, reason, live: call.live });
      yield* record("tandem.call.ended", {
        reason,
        live: call.live,
        durationMs: (yield* Clock.currentTimeMillis) - call.grantedAt,
      });
      if (call.live) yield* hooks.event({ kind: "failed", reason });
      yield* Deferred.succeed(call.ended, reason);
    });

    /** Gives the call the board and recent words, and with them the microphone. */
    const greet = Effect.gen(function* () {
      const call = yield* Ref.get(current);
      if (call === undefined || !call.offered || call.live) return;
      const start = yield* hooks.start;
      if (Option.isNone(start)) return yield* say({ callId: call.id, stay: true });
      const { listening, bubbles } = yield* hooks.board;
      const board = bubbles.map(callBubble);
      yield* change(call.id, (now) => ({ ...now, offered: false, board }));
      const { screen, recent } = start.value;
      const problemReports = yield* ServerSettings.problemReportsOn(settings);
      yield* say({
        callId: call.id,
        hello: {
          type: "hello",
          protocol: TANDEM_CALL_PROTOCOL,
          rules: orchestratorRules(problemReports),
          // The helper puts in what its microphone does by then.
          listening,
          bubbles: board,
          ...(screen === undefined ? {} : { screen }),
          ...(recent === "" ? {} : { recent }),
        },
      });
    }).pipe(telling.withPermits(1));

    const tell = Effect.fnUntraced(function* (news: TandemCallClientFrame | "stopped" | undefined) {
      const call = yield* Ref.get(current);
      if (call?.board === undefined) return;
      const board = (yield* hooks.board).bubbles.map(callBubble);
      const { changed, removed } = boardChanges(call.board, board);
      if (changed.length > 0 || removed.length > 0 || news === "stopped") {
        yield* change(call.id, (now) => ({ ...now, board }));
        const update = { type: "board" as const, changed, removed };
        yield* say({
          callId: call.id,
          frame: news === "stopped" ? { ...update, stopped: true } : update,
        });
      }
      if (news !== undefined && news !== "stopped") yield* say({ callId: call.id, frame: news });
    }, telling.withPermits(1));

    /** A grant for the account bound now: one asked for as that changed can be for the last. */
    const grantNow = Effect.gen(function* () {
      while (true) {
        const { changes } = account;
        const grant = yield* client.grant;
        if (changes === account.changes) return grant;
      }
    });

    yield* client.onAccountChange((bound) =>
      Effect.gen(function* () {
        const same = bound && account.bound;
        account.bound = bound;
        if (same) return;
        account.changes += 1;
        yield* hooks.accountChanged;
        yield* say({ accountChanged: true });
        if (bound) {
          if ((yield* SubscriptionRef.get(wanted)).on) yield* Queue.offer(nudge, undefined);
          return;
        }
        const call = yield* Ref.get(current);
        if (call === undefined) return;
        yield* say({ callId: call.id, close: true });
        // The change waits for this, and the session can be in the middle of a decision.
        yield* Effect.forkIn(leave(call.id, ACCOUNT_CHANGED), scope, { startImmediately: true });
      }),
    );

    /** Asks for one call, and waits for it to end. */
    const attempt: Effect.Effect<string> = Effect.gen(function* () {
      const askedAt = yield* Clock.currentTimeMillis;
      const goneBefore = helpersGone;
      const grant = yield* grantNow;
      const grantedAt = yield* Clock.currentTimeMillis;
      const ms = grantedAt - askedAt;
      yield* Effect.logInfo("tandem.call.grant", {
        ...(grant.granted ? { callId: grant.callId } : { reason: grant.reason }),
        ms,
      });
      yield* record("tandem.call.asked", {
        granted: grant.granted,
        reason: grant.granted ? undefined : grant.reason,
        ms,
      });
      if (helpersGone !== goneBefore && !(yield* SubscriptionRef.get(wanted)).on) return RELEASED;
      if (!grant.granted) {
        yield* Queue.clear(nudge);
        yield* say({ refused: grant.reason });
        return grant.reason;
      }
      const { callId, endpoint, token } = grant;
      const ended = yield* Deferred.make<string>();
      yield* Ref.set(current, {
        id: callId,
        grantedAt,
        ended,
        offered: false,
        board: undefined,
        live: false,
        rev: 0,
        stoppedAt: -1,
        waiting: undefined,
      });
      yield* say({ connect: { callId, endpoint, token } });
      const idle = SubscriptionRef.changes(wanted).pipe(
        Stream.switchMap(({ on }) => (on ? Stream.never : Stream.fromEffect(Effect.sleep(IDLE)))),
        Stream.runHead,
      );
      const off = hooks.on.pipe(
        Stream.filter((on) => !on),
        Stream.runHead,
      );
      return yield* Effect.raceFirst(
        Deferred.await(ended),
        Effect.raceFirst(idle, off).pipe(
          Effect.andThen(say({ callId, close: true })),
          Effect.andThen(leave(callId, RELEASED)),
          Effect.as(RELEASED),
        ),
      );
    });

    const nudged = Queue.take(nudge);
    yield* Effect.gen(function* () {
      let drops = 0;
      while (true) {
        yield* nudged;
        while (Option.getOrElse(yield* Stream.runHead(hooks.on), () => false)) {
          const askedAt = yield* Clock.currentTimeMillis;
          const reason = yield* attempt;
          const lasted = (yield* Clock.currentTimeMillis) - askedAt;
          if (lasted >= Duration.toMillis(ASK_AGAIN)) drops = 0;
          if (reason === DROPPED) drops += 1;
          if (reason === RELEASED) break;
          const waited = yield* nudged.pipe(Effect.timeoutOption(againAfter(reason, drops)));
          if (Option.isNone(waited) && !(yield* SubscriptionRef.get(wanted)).on) break;
        }
      }
    }).pipe(Effect.forkScoped);

    yield* hooks.boards.pipe(
      Stream.runForEach(() => tell(undefined)),
      Effect.forkScoped,
    );

    const onFrame = Effect.fn("TandemCall.onFrame")(function* (call: Call, raw: unknown) {
      const frame = Option.getOrUndefined(decodeFrame(raw));
      if (frame === undefined) {
        return yield* Effect.logWarning("Tandem could not read a frame of its call", {
          callId: call.id,
        });
      }
      if (frame.type === "wake") return yield* hooks.event({ kind: "wake" });
      if (frame.type === "action") {
        if (frame.kind === "steer" && frame.bubbleId !== undefined) {
          yield* hooks.steering(frame.decisionId, frame.bubbleId);
        }
        return;
      }
      // The helper keeps the others to itself.
      if (frame.type !== "decision") return;
      const { id, heard, actions, slip } = frame.decision;
      const now = yield* Clock.currentTimeMillis;
      const { waiting } = call;
      const spokenAt =
        waiting !== undefined && heard.rev >= waiting.rev ? waiting.spokenAt : undefined;
      yield* record("tandem.decision", {
        source: "call",
        outcome: call.live && heard.rev > call.stoppedAt ? "decided" : "overtaken",
        ms: waiting === undefined ? undefined : now - waiting.since,
        sinceSpeechMs: spokenAt === undefined ? undefined : now - spokenAt,
      });
      yield* change(call.id, (before) => ({
        ...before,
        waiting:
          before.waiting === undefined || heard.rev >= before.waiting.rev
            ? undefined
            : { ...before.waiting, since: now },
      }));
      yield* Queue.offer(answers, { actions, slip, from: { callId: call.id, id, heard } });
    });

    // Judging a correction takes a moment, and the pill's other events must not wait for it.
    yield* Queue.take(answers).pipe(
      Effect.flatMap(hooks.decide),
      Effect.forever,
      Effect.forkScoped,
    );

    /** One at a time: it sleeps until the oldest wait would be too long. */
    const watch = Effect.fnUntraced(function* (id: string) {
      while (true) {
        const call = yield* Ref.get(current);
        if (call?.id !== id) return;
        const now = yield* Clock.currentTimeMillis;
        const left = (call.waiting?.since ?? now) + Duration.toMillis(TOO_SLOW) - now;
        if (left <= 0) {
          yield* say({ callId: id, close: true });
          return yield* leave(id, "slow");
        }
        yield* Effect.sleep(left);
      }
    });

    return {
      path: "call",
      live: Effect.map(Ref.get(current), (call) => (call?.live === true ? call.id : undefined)),
      answers: Effect.map(
        Ref.get(current),
        (call) => call?.live === true && call.rev > call.stoppedAt,
      ),
      counts: ({ callId, heard }) =>
        Effect.map(
          Ref.get(current),
          (call) => call?.live === true && call.id === callId && heard.rev > call.stoppedAt,
        ),
      awaits: Effect.gen(function* () {
        const since = yield* Clock.currentTimeMillis;
        yield* Ref.update(current, (call) =>
          call === undefined
            ? call
            : { ...call, waiting: call.waiting ?? { rev: call.rev, since } },
        );
      }),
      lines: Stream.fromQueue(lines),
      listening: want,
      settled: greet,
      tell,
      tellStopped: tell("stopped"),
      heard: Effect.fnUntraced(function* (rev, worth, spokenAt) {
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(current, (call) =>
          call === undefined
            ? call
            : {
                ...call,
                rev,
                waiting: worth
                  ? { rev, since: call.waiting?.since ?? now, spokenAt }
                  : call.waiting,
              },
        );
      }),
      stop: Ref.update(current, (call) =>
        call === undefined ? call : { ...call, stoppedAt: call.rev, waiting: undefined },
      ),
      gone: Effect.gen(function* () {
        helpersGone += 1;
        yield* want(false);
        yield* Queue.clear(nudge);
        const call = yield* Ref.get(current);
        if (call !== undefined) yield* leave(call.id, RELEASED);
      }),
      take: Effect.fn("TandemCall.take")(function* (said) {
        if (said.state === "wanted") {
          yield* want(true);
          yield* Queue.offer(nudge, undefined);
          return;
        }
        const call = yield* Ref.get(current);
        if (call === undefined || said.callId !== call.id) return;
        if (said.frame !== undefined) return yield* onFrame(call, said.frame);
        if (said.state === "idle") {
          yield* change(call.id, (now) => ({ ...now, offered: true }));
          yield* greet;
        } else if (said.state === "live") {
          yield* change(call.id, (now) => ({ ...now, live: true }));
          yield* hooks.event({ kind: "live" });
          yield* Effect.forkIn(watch(call.id), scope);
        } else if (said.state === "ended") {
          const reason = said.reason ?? DROPPED;
          yield* leave(call.id, isRefusal(reason) || reason === "slow" ? reason : DROPPED);
        }
      }),
    } satisfies CallSource;
  });

  return TandemCall.of({ open });
});

export const layer = Layer.effect(TandemCall, make).pipe(Layer.provide(TandemCallClient.layer));
