/**
 * One voice: while the live session is on, replies are said one after another, in the order they
 * became ready. Where they play says when one is over (`TandemReplyOver`), as audio that was handed
 * over is still to be heard.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type { TandemReplyOver } from "@t3tools/contracts/tandemSession";
import type { TandemVoicePreviewInput } from "@t3tools/contracts/tandemVoice";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import type { SaidAloud } from "./TandemReplyVoice.ts";

export interface Reply {
  readonly text: string;
  readonly threadId?: ThreadId | undefined;
  /** Its newest reply replaces one that waits; Tandem's own thread keeps both. */
  readonly isBubble: boolean;
  /** Said even with voice replies off. */
  readonly aloud: boolean;
  /** Whether it goes on a card when it isn't said. */
  readonly onCard: boolean;
  readonly choice?: TandemVoicePreviewInput;
  /** Runs once the user hears it, or can read it. */
  readonly told: (aloud: boolean) => Effect.Effect<void>;
}

interface Waiting extends Reply {
  readonly outcome: Deferred.Deferred<SaidAloud>;
  /** It tells of the question on its bubble's card. */
  readonly asks: boolean;
}

type Cut = NonNullable<TandemReplyOver["cut"]>;

interface Saying {
  readonly turn: number;
  readonly over: Deferred.Deferred<void>;
  /** The player has it. */
  readonly began: boolean;
  /** Cut off before its end was known; Stop outweighs the user talking. */
  readonly cut: Cut | undefined;
}

interface State {
  readonly saying: Saying | undefined;
  readonly waiting: ReadonlyArray<Waiting>;
  /** Bubbles with a question that none of their replies told of yet. */
  readonly untold: ReadonlySet<ThreadId>;
}

const without = (threads: ReadonlySet<ThreadId>, threadId: ThreadId | undefined) =>
  new Set([...threads].filter((one) => one !== threadId));

/** What becomes of the replies that wait when the one being said is cut off. */
const WAITING_ONCE_CUT: Record<Cut, "cards" | "gone"> = {
  user: "cards",
  stop: "gone",
};

const SILENT: SaidAloud = { spoken: false };

export const make = Effect.fn("TandemReplyTurns.make")(function* (sink: {
  readonly voice: {
    readonly say: (
      text: string,
      aloud: boolean,
      choice?: TandemVoicePreviewInput,
      turn?: number,
    ) => Effect.Effect<SaidAloud>;
    readonly idle: Effect.Effect<void>;
    readonly stop: Effect.Effect<void>;
  };
  /** Undefined where nothing tells when a reply is over: it is once its audio was handed over. */
  readonly player:
    | {
        /** Nothing more of this reply comes; `cut` also silences it. `over` always follows. */
        readonly end: (
          turn: number,
          cut: boolean,
        ) => Effect.Effect<void, DesktopControlUnavailableError>;
        readonly over: Stream.Stream<TandemReplyOver>;
        /** The player went away, and with it whatever it was saying. */
        readonly gone?: Stream.Stream<void>;
      }
    | undefined;
  /** Whether the user still wants it: the session is on, and its bubble didn't pop. */
  readonly wanted: (reply: Reply) => Effect.Effect<boolean>;
  readonly card: (text: string, threadId: ThreadId | undefined) => Effect.Effect<void>;
}) {
  const { voice, player } = sink;
  const scope = yield* Effect.scope;
  const state = yield* Ref.make<State>({
    saying: undefined,
    waiting: [],
    untold: new Set(),
  });
  const ready = yield* Queue.unbounded<void>();
  let turns = 0;

  const drop = (replies: ReadonlyArray<Waiting>) =>
    Effect.forEach(replies, ({ outcome }) => Deferred.succeed(outcome, SILENT), { discard: true });

  /** A thread has one card for its answers, so what it says at once goes on it together. */
  const putOnCards = Effect.fn("TandemReplyTurns.putOnCards")(function* (
    replies: ReadonlyArray<Waiting>,
  ) {
    const written = yield* Effect.filter(
      replies.filter(({ onCard }) => onCard),
      sink.wanted,
    );
    for (const threadId of new Set(written.map((reply) => reply.threadId))) {
      const own = written.filter((reply) => reply.threadId === threadId);
      yield* sink.card(own.map(({ text }) => text).join("\n\n"), threadId);
      yield* Effect.forEach(own, ({ told }) => told(false), { discard: true });
    }
    yield* drop(replies);
  });

  /** Takes out all that wait, and marks the one being said if that was Stop. */
  const empty = (stopped: boolean) =>
    Ref.getAndUpdate(state, ({ saying, untold }) => ({
      untold,
      saying: saying && { ...saying, cut: stopped ? "stop" : saying.cut },
      waiting: [],
    }));

  const isOver = Effect.fn("TandemReplyTurns.isOver")(function* ({
    turn,
    cut,
  }: {
    readonly turn: number;
    readonly cut?: Cut | undefined;
  }) {
    const { saying } = yield* Ref.get(state);
    if (saying?.turn !== turn) return;
    // What cut it off before emptied it too, and what waits by now is from after that.
    if (cut !== undefined && saying.cut === undefined) {
      const left = yield* empty(cut === "stop");
      yield* voice.stop;
      yield* WAITING_ONCE_CUT[cut] === "cards" ? putOnCards(left.waiting) : drop(left.waiting);
    }
    yield* Deferred.succeed(saying.over, undefined);
  });

  const end = (turn: number, cut: boolean) =>
    player === undefined
      ? isOver({ turn })
      : player.end(turn, cut).pipe(Effect.catch(() => isOver({ turn })));

  const run = Effect.fn("TandemReplyTurns.run")(function* (reply: Waiting, { turn, over }: Saying) {
    if (!(yield* sink.wanted(reply))) return yield* drop([reply]);
    const isCut = (yield* Ref.get(state)).saying?.cut !== undefined;
    const said = isCut ? SILENT : yield* voice.say(reply.text, reply.aloud, reply.choice, turn);
    const cut = yield* Ref.modify(state, (now): [Cut | undefined, State] => [
      now.saying?.cut,
      { ...now, saying: now.saying && { ...now.saying, began: said.spoken } },
    ]);
    // Its first piece can reach the player just after what cut it off.
    if (cut !== undefined) yield* voice.stop;
    if (cut === "user") yield* putOnCards([reply, ...(yield* empty(false)).waiting]);
    else if (cut === undefined && !said.spoken) yield* putOnCards([reply]);
    if (!said.spoken) return yield* drop([reply]);
    if (cut === undefined) yield* reply.told(true);
    yield* Deferred.succeed(reply.outcome, said);
    yield* voice.idle;
    yield* end(turn, cut !== undefined);
    yield* Deferred.await(over);
  });

  /** The user talked while the player had no reply: the one on its way there isn't said either. */
  const talkedBetween = Effect.gen(function* () {
    const { saying } = yield* Ref.get(state);
    if (saying === undefined) return yield* putOnCards((yield* empty(false)).waiting);
    if (saying.began) {
      yield* isOver({ turn: saying.turn, cut: "user" });
      return yield* Effect.forkIn(end(saying.turn, true), scope);
    }
    // `run` puts it on a card together with those that wait, as a thread has one card.
    yield* Ref.update(state, (now) => ({
      ...now,
      saying: now.saying && { ...now.saying, cut: now.saying.cut ?? "user" },
    }));
    yield* voice.stop;
  });

  const sayNext = Effect.gen(function* () {
    yield* Queue.take(ready);
    const saying: Saying = {
      turn: ++turns,
      over: yield* Deferred.make<void>(),
      began: false,
      cut: undefined,
    };
    const reply = yield* Ref.modify(state, (now): [Waiting | undefined, State] => {
      const [first, ...rest] = now.waiting;
      return first === undefined ? [undefined, now] : [first, { ...now, saying, waiting: rest }];
    });
    if (reply === undefined) return;
    yield* run(reply, saying);
    yield* Ref.update(state, (now) => ({ ...now, saying: undefined }));
  });
  yield* sayNext.pipe(Effect.forever, Effect.forkScoped);
  if (player !== undefined) {
    yield* player.over.pipe(
      Stream.runForEach(({ turn, cut }) =>
        turn === undefined ? talkedBetween : isOver({ turn, cut }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* (player.gone ?? Stream.never).pipe(
      Stream.runForEach(() =>
        Effect.flatMap(Ref.get(state), ({ saying }) =>
          // One that is still being made plays on the next player.
          saying?.began === true ? isOver({ turn: saying.turn }) : Effect.void,
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  return {
    /** `outcome` comes once it is said, on a card or dropped, so a reply that `waits` is long in coming. */
    say: Effect.fn("TandemReplyTurns.say")(function* (reply: Reply) {
      const outcome = yield* Deferred.make<SaidAloud>();
      const { waits, replaced } = yield* Ref.modify(state, ({ saying, waiting, untold }) => {
        const isOld = (one: Waiting) => reply.isBubble && one.threadId === reply.threadId;
        const asks = reply.threadId !== undefined && untold.has(reply.threadId);
        return [
          { waits: saying !== undefined || waiting.length > 0, replaced: waiting.filter(isOld) },
          {
            saying,
            waiting: [...waiting.filter((one) => !isOld(one)), { ...reply, outcome, asks }],
            untold: asks ? without(untold, reply.threadId) : untold,
          },
        ];
      });
      yield* drop(replaced);
      yield* Queue.offer(ready, undefined);
      return { waits, outcome: Deferred.await(outcome) };
    }),
    /** A question of this bubble is on its card. Its reply that waits tells of it, or else its next. */
    asked: (threadId: ThreadId) =>
      Ref.update(state, (now) => {
        const isIts = (one: Waiting) => one.isBubble && one.threadId === threadId;
        return now.waiting.some(isIts)
          ? {
              ...now,
              waiting: now.waiting.map((one) => (isIts(one) ? { ...one, asks: true } : one)),
            }
          : { ...now, untold: new Set(now.untold).add(threadId) };
      }),
    /** That question was answered, so it isn't said any more. A newer reply still is. */
    answered: Effect.fn("TandemReplyTurns.answered")(function* (threadId: ThreadId) {
      const isIts = (one: Waiting) => one.asks && one.threadId === threadId;
      const { waiting } = yield* Ref.getAndUpdate(state, (now) => ({
        ...now,
        waiting: now.waiting.filter((one) => !isIts(one)),
        untold: without(now.untold, threadId),
      }));
      yield* drop(waiting.filter(isIts));
    }),
    /** Silences the reply being said and all that wait. */
    stop: Effect.gen(function* () {
      const { saying, waiting } = yield* empty(true);
      yield* voice.stop;
      yield* drop(waiting);
      // The helper can be in a batch that Stop is still ending.
      if (saying !== undefined) yield* Effect.forkIn(end(saying.turn, true), scope);
    }),
  };
});
