/**
 * Tandem's live session (docs/internals/26_tandem-turns-redesign.md): holds the words being said, in
 * memory only, and the bubble board, and carries out what a decision source makes of them.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type {
  TandemAction,
  TandemBoard,
  TandemBubble,
  TandemHeard,
  TandemListeningState,
} from "@t3tools/contracts/tandemSession";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as DecisionEngine from "../bots/DecisionEngine.ts";
import * as Kev from "../bots/Kev.ts";
import * as KevBinding from "../bots/KevBinding.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TandemApprovals from "./TandemApprovals.ts";
import * as TandemBoardLogic from "./TandemBoard.ts";
import * as TandemBubbles from "./TandemBubbles.ts";
import type { Answer, Situation, SourceEvent } from "./TandemDecisionSource.ts";
import * as TandemQueue from "./TandemQueue.ts";
import * as TandemFallbackSource from "./TandemFallbackSource.ts";
import { CALLED_BACK, leftBoard, wantsApproval } from "./TandemRules.ts";
import * as TandemRelevance from "./TandemRelevance.ts";
import * as TandemSessionLog from "./TandemSessionLog.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";
import * as TandemTranscript from "./TandemTranscript.ts";

/** TruSphere logs and rate-limits Tandem's own questions under this. */
const DECISION_LABEL = "tandem";

export interface Words {
  /** One utterance; the same id again rewrites it. */
  readonly id: string;
  /** All of it so far. */
  readonly text: string;
  readonly final: boolean;
  /** Typed words are finished and never change. */
  readonly typed: boolean;
  /** How long ago the microphone last heard a voice, as speech recognition runs behind. */
  readonly quietMs?: number;
}

/** What the pill does for the session. */
export type SessionOutput =
  | { readonly kind: "reply"; readonly text: string; readonly subjectChanged: boolean }
  | { readonly kind: "listen"; readonly state: TandemListeningState }
  /** No source can decide, so the pill's thread takes what was just said. */
  | { readonly kind: "last-resort"; readonly text: string }
  | { readonly kind: "decided" };

export interface TaskNews {
  readonly task: { readonly id: string; readonly title: string };
  readonly threadId: ThreadId;
  readonly status: string;
  readonly finding: string;
}

export class TandemSession extends Context.Service<
  TandemSession,
  {
    /** Desktop control and the live session setting are both on. */
    readonly on: Effect.Effect<boolean>;
    /**
     * Takes words; false when the pill's thread has to, because no source can decide. Tandem's own
     * voice is always taken.
     */
    readonly hear: (words: Words) => Effect.Effect<boolean>;
    /** The pill opened: gets a source ready, trying again after a failure. */
    readonly opened: Effect.Effect<void>;
    /** One line about the screen, for the next decision. */
    readonly screen: (summary: string) => Effect.Effect<void>;
    /** A bubble told the user something. */
    readonly reported: (threadId: ThreadId, text: string) => Effect.Effect<void>;
    /** Tandem told the user this. Said aloud, the microphone may hear it too. */
    readonly told: (text: string, aloud: boolean) => Effect.Effect<void>;
    readonly taskNews: (news: TaskNews) => Effect.Effect<void>;
    /** One line of news for the next decision. */
    readonly noted: (line: string) => Effect.Effect<void>;
    /** Ends one bubble, as the user asked from a client. */
    readonly pop: (bubbleId: string) => Effect.Effect<void>;
    /** Makes one bubble a normal thread; false when the board has no bubble by that id. */
    readonly promote: (
      bubble: { readonly bubbleId: string } | { readonly threadId: ThreadId },
    ) => Effect.Effect<boolean, DesktopControlUnavailableError>;
    /** What the pill's microphone does now, whoever changed it. */
    readonly listens: (state: TandemListeningState) => Effect.Effect<void>;
    /** The threads of the bubbles at work now. */
    readonly workingThreads: Effect.Effect<ReadonlyArray<ThreadId>>;
    /** Stops what every bubble is doing; they stay on the board. */
    readonly stop: Effect.Effect<void>;
    readonly board: Effect.Effect<TandemBoard>;
    /** The board now, then after every change. */
    readonly boards: Stream.Stream<TandemBoard>;
    readonly outputs: Stream.Stream<SessionOutput>;
  }
>()("t3/desktopControl/TandemSession") {}

interface MadeDecision {
  readonly id: string;
  /** How many words it had read. */
  readonly words: number;
  readonly rewritten: boolean;
}

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const bubbles = yield* TandemBubbles.TandemBubbles;
  const fallback = yield* TandemFallbackSource.TandemFallback;
  const engine = yield* DecisionEngine.DecisionEngine;
  const log = yield* TandemSessionLog.TandemSessionLog;
  const queue = yield* TandemQueue.TandemQueue;
  const approvals = yield* TandemApprovals.TandemApprovals;
  const scope = yield* Effect.scope;
  const startedAt = yield* Clock.currentTimeMillis;

  const state = yield* SubscriptionRef.make(TandemBoardLogic.emptyState("fallback"));
  const outputs = yield* PubSub.unbounded<SessionOutput>();
  const transcript = yield* Ref.make(TandemTranscript.EMPTY_TRANSCRIPT);
  const screenLine = yield* Ref.make<string | undefined>(undefined);
  const news = yield* Ref.make<ReadonlyArray<string>>([]);
  /** The newest words no decision has read, for the last resort. */
  const unread = yield* Ref.make<Words | undefined>(undefined);
  const typed = yield* Ref.make(false);
  const told = yield* Ref.make(TandemRelevance.NOTHING_TOLD);
  /** When the utterance being said began. */
  const speech = yield* Ref.make({ id: "", startedAt: 0 });
  /** The last change worth a decision. */
  const worth = yield* Ref.make({ id: "", rev: 0 });
  const asked = yield* Ref.make<
    | {
        readonly heard: TandemHeard;
        readonly words: number;
        readonly typed: boolean;
        /** The first word that was rewritten since. */
        readonly changedFrom: number | null;
      }
    | undefined
  >(undefined);
  const decisions = yield* Ref.make<ReadonlyArray<MadeDecision>>([]);
  const decisionCount = yield* Ref.make(0);
  /** Bubbles whose thread the board has not heard of yet. */
  const launching = yield* SubscriptionRef.make(0);
  // Decisions, thread events and commands change the board one at a time.
  const lock = yield* Semaphore.make(1);

  const on = settings.getSettings.pipe(
    Effect.map((current) => current.enableDesktopControl && current.tandemLiveSession),
    Effect.orElseSucceed(() => false),
  );
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const tell = (line: string) => Ref.update(news, (all) => [...all, line]);
  const edit = (change: (state: TandemBoardLogic.SessionState) => TandemBoardLogic.SessionState) =>
    SubscriptionRef.update(state, change);

  const situation: Effect.Effect<Situation> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const words = yield* Ref.get(transcript);
    const heard = TandemTranscript.heardOf(words, startedAt);
    yield* Ref.set(asked, {
      heard,
      words: TandemTranscript.wordCount(words),
      typed: yield* Ref.get(typed),
      changedFrom: null,
    });
    return {
      heard,
      packet: {
        board: (yield* SubscriptionRef.get(state)).board,
        ...TandemTranscript.recentWords(words, now),
        screen: yield* Ref.get(screenLine),
        changed: yield* Ref.getAndSet(news, []),
      },
    };
  });
  const carryOut = (effects: ReadonlyArray<TandemBoardLogic.SessionEffect>, finished: boolean) =>
    Effect.forEach(effects, (effect) => perform(effect, finished), { discard: true });

  const warnPromote = (threadId: ThreadId) =>
    Effect.catch((cause: TandemBubbles.TandemBubbleError) =>
      Effect.logWarning("Tandem could not promote a bubble", { threadId, cause }),
    );

  const perform = Effect.fn("TandemSession.perform")(function* (
    effect: TandemBoardLogic.SessionEffect,
    finished: boolean,
  ): Effect.fn.Return<void> {
    switch (effect.kind) {
      case "launch": {
        yield* SubscriptionRef.update(launching, (count) => count + 1);
        // Forked, so the next decision never waits for a thread to start.
        yield* bubbles
          .launch({
            goal: effect.goal,
            finished: finished || effect.approved !== undefined,
            ...(effect.approved === undefined ? {} : { approved: effect.approved }),
          })
          .pipe(
            Effect.matchEffect({
              onSuccess: Effect.fnUntraced(function* (threadId) {
                if (effect.approved !== undefined) yield* queue.favour(threadId, "approved");
                const applied = TandemBoardLogic.launched(
                  yield* SubscriptionRef.get(state),
                  effect.bubbleId,
                  threadId,
                );
                yield* SubscriptionRef.set(state, applied.state);
                yield* carryOut(applied.effects, finished);
                const bubble = TandemBoardLogic.bubbleOfThread(applied.state, threadId);
                if (bubble?.state === "landed") {
                  yield* bubbles.interrupt(threadId, "The user stopped Tandem.");
                }
              }, lock.withPermits(1)),
              onFailure: (error) =>
                Effect.logWarning("Tandem could not start a bubble", {
                  bubbleId: effect.bubbleId,
                  cause: error,
                }).pipe(
                  Effect.andThen(
                    edit((now) => TandemBoardLogic.launchFailed(now, effect.bubbleId)),
                  ),
                  Effect.andThen(
                    PubSub.publish(outputs, {
                      kind: "reply",
                      text: error.reason,
                      subjectChanged: false,
                    }),
                  ),
                  Effect.asVoid,
                ),
            }),
            Effect.ensuring(SubscriptionRef.update(launching, (count) => count - 1)),
            Effect.forkIn(scope),
          );
        return;
      }
      case "send":
        // Its hands stop now; its run is replaced by the message that follows.
        if (effect.restart) {
          yield* queue.drop(effect.threadId, "corrected");
          yield* queue.favour(effect.threadId, "correction");
        } else if (effect.approved === true) {
          yield* queue.favour(effect.threadId, "approved");
        }
        yield* bubbles
          .send({
            threadId: effect.threadId,
            text: effect.text,
            restart: effect.restart,
            finished: finished || effect.approved === true,
            ...(effect.goal === undefined ? {} : { goal: effect.goal }),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Tandem could not reach a bubble", {
                threadId: effect.threadId,
                cause: error,
              }),
            ),
          );
        if (effect.restart) yield* queue.admit(effect.threadId);
        return;
      case "end":
        yield* queue.drop(effect.threadId, "popped");
        yield* Effect.forkIn(
          bubbles.end(effect.threadId, "Its goal left the Tandem board."),
          scope,
        );
        return;
      case "promote":
        yield* bubbles.promote(effect.threadId).pipe(warnPromote(effect.threadId));
        return;
      case "log":
        yield* tell(leftBoard(effect.entry));
        yield* log.append(effect.entry);
        return;
      case "reply":
        yield* PubSub.publish(outputs, effect);
        return;
      case "listen":
        yield* PubSub.publish(outputs, effect);
        return;
    }
  });

  /**
   * TruSphere's decision engine says whether new words conflict with a bubble. No conflict makes a
   * steer an addition; with no answer the orchestrator's own choice stands.
   */
  const judged = Effect.fn("TandemSession.judged")(function* (action: TandemAction) {
    if (action.kind !== "steer") return action;
    const bubble = (yield* SubscriptionRef.get(state)).board.bubbles.find(
      (candidate) => candidate.id === action.bubbleId,
    );
    if (bubble === undefined) return action;
    const conflict = yield* engine
      .decide({
        label: DECISION_LABEL,
        state: { goal: bubble.goal, findings: bubble.findings, newWords: action.text },
        questions: [
          {
            key: "conflict",
            type: "choice",
            prompt:
              "An assistant is working on `goal`. The person now says `newWords`. Does it have to stop what it is doing?",
            choices: {
              conflict: "The new words contradict the goal, so work on it as it stands is wrong.",
              addition: "The new words add to or narrow the goal, so the work so far still counts.",
            },
          },
        ],
      })
      .pipe(
        Effect.map(({ answers, requestMs }) => ({ answer: answers["conflict"], requestMs })),
        Effect.catch((error) =>
          Effect.logInfo("tandem.conflict", { code: error.code }).pipe(Effect.as(undefined)),
        ),
      );
    if (conflict === undefined) return action;
    const choice = conflict.answer?.type === "choice" ? conflict.answer.choice : undefined;
    yield* Effect.logInfo("tandem.conflict", {
      bubbleId: bubble.id,
      choice,
      requestMs: conflict.requestMs,
    });
    return choice === "addition" ? { ...action, kind: "add" as const } : action;
  });

  /** What a spoken yes rests on: when it was said, and which of its words can still change. */
  const yesOf = Effect.fn("TandemSession.yesOf")(function* (
    { words: quoted }: { readonly words?: string | undefined },
    basis: { readonly heard: TandemHeard; readonly words: number },
  ) {
    const said =
      quoted === undefined
        ? undefined
        : TandemTranscript.endOf(yield* Ref.get(transcript), quoted, basis.words);
    const upTo = said?.words ?? basis.words;
    return {
      seen: yield* approvals.seenAt(said?.at ?? startedAt + basis.heard.audioMs),
      ...(upTo <= basis.heard.settled ? {} : { unsettled: upTo }),
    };
  });

  /** Under the lock: approvals that waited for their words count now, or go if those changed. */
  const settleHeld = Effect.fn("TandemSession.settleHeld")(function* (changedFrom: number | null) {
    const now = yield* SubscriptionRef.get(state);
    if (!TandemBoardLogic.hasHeld(now)) return;
    const { settled } = TandemTranscript.heardOf(yield* Ref.get(transcript), startedAt);
    const read = (yield* Ref.get(decisions)).findLast(({ rewritten }) => !rewritten);
    const applied = TandemBoardLogic.settle(now, {
      settled,
      changedFrom,
      readTo: (yield* Ref.get(unread)) === undefined ? undefined : (read?.words ?? 0),
      over: now.board.listening === "sleeping" || now.board.path === "thread",
    });
    yield* SubscriptionRef.set(state, applied.state);
    yield* carryOut(applied.effects, false);
  });

  const decide = Effect.fn("TandemSession.decide")(function* (input: Answer) {
    const basis = yield* Ref.get(asked);
    const words = yield* Ref.get(transcript);
    const read = {
      heard: basis?.heard ?? TandemTranscript.heardOf(words, startedAt),
      words: basis?.words ?? TandemTranscript.wordCount(words),
    };
    if (basis !== undefined && basis.heard.rev >= (yield* Ref.get(worth)).rev) {
      yield* Ref.set(unread, undefined);
    }
    const actions = yield* Effect.forEach(input.actions, judged);
    const id = `d${yield* Ref.updateAndGet(decisionCount, (count) => count + 1)}`;
    const made = yield* Ref.get(decisions);
    const yeses = new Map<TandemAction, Effect.Success<ReturnType<typeof yesOf>>>();
    for (const action of actions) {
      if (action.kind === "approved" && action.via === "spoken-yes")
        yeses.set(action, yield* yesOf(action, read));
    }
    // An instruction rests on all that was read, and on what was said since, as it may go on.
    const settled = read.words <= read.heard.settled && (yield* Ref.get(unread)) === undefined;
    const applied = TandemBoardLogic.applyDecision(
      yield* SubscriptionRef.get(state),
      {
        id,
        heard: read.heard,
        actions,
        ...(input.slip === undefined ? {} : { slip: input.slip }),
      },
      {
        now: yield* nowIso,
        rewritten: new Set(made.filter((one) => one.rewritten).map((one) => one.id)),
        yes: (action) => yeses.get(action),
        ...(settled ? {} : { unsettled: read.words }),
      },
    );
    yield* Ref.set(decisions, [
      ...made.slice(-50),
      { id, words: basis?.words ?? 0, rewritten: false },
    ]);
    yield* SubscriptionRef.set(state, applied.state);
    yield* Effect.logInfo("tandem.decision", {
      id,
      rev: basis?.heard.rev,
      actions: actions.map((action) => action.kind),
      bubbles: applied.state.board.bubbles.length,
    });
    yield* carryOut(applied.effects, basis?.typed === true);
    yield* settleHeld((yield* Ref.get(asked))?.changedFrom ?? null);
    yield* PubSub.publish(outputs, { kind: "decided" });
  }, lock.withPermits(1));
  const source = yield* fallback.open(situation, decide);

  const hear: TandemSession["Service"]["hear"] = Effect.fn("TandemSession.hear")(function* (words) {
    // Asleep, nothing said goes any further, not even into memory.
    const { board } = yield* SubscriptionRef.get(state);
    if (!words.typed && board.listening === "sleeping") return true;
    const at = yield* Clock.currentTimeMillis;
    const { startedAt: began } = yield* Ref.updateAndGet(speech, (now) =>
      now.id === words.id ? now : { id: words.id, startedAt: at },
    );
    const utterance = TandemTranscript.split(words.text);
    const said = {
      utterance,
      startedAt: began,
      approvalWaits: board.bubbles.some(({ approval }) => approval !== undefined),
    };
    const lastTold = yield* Ref.get(told);
    if (board.path === "thread") {
      return !words.typed && TandemRelevance.isEcho(lastTold, { ...said, fresh: utterance });
    }
    const heard = TandemTranscript.hear(yield* Ref.get(transcript), {
      ...words,
      at: at - (words.quietMs ?? 0),
    });
    yield* Ref.set(transcript, heard.transcript);
    const from = heard.changedFrom;
    if (from !== null) {
      yield* Ref.update(decisions, (all) =>
        all.map((one) => (one.words > from ? { ...one, rewritten: true } : one)),
      );
      yield* Ref.update(asked, (one) =>
        one === undefined ? one : { ...one, changedFrom: Math.min(one.changedFrom ?? from, from) },
      );
    }
    const asks =
      from !== null &&
      (words.typed || !TandemRelevance.skips(lastTold, { ...said, fresh: heard.fresh }));
    if (asks) yield* Ref.set(worth, { id: words.id, rev: heard.transcript.rev });
    yield* Ref.update(unread, (waiting) => (asks || waiting?.id === words.id ? words : waiting));
    // An approval must see that there is more to read, so this comes after `unread`.
    if (TandemBoardLogic.hasHeld(yield* SubscriptionRef.get(state))) {
      // Forked: a decision can hold the board for a moment, and listening never waits for it.
      yield* settleHeld(from).pipe(lock.withPermits(1), Effect.forkIn(scope));
    }
    if (!asks) {
      const last = (yield* Ref.get(asked))?.heard;
      const { id, rev } = yield* Ref.get(worth);
      // The model may have waited for these words to settle, and no more are coming.
      if (words.final && id === words.id && last?.tentative === true && last.rev >= rev) {
        yield* source.changed(false);
      }
      return true;
    }
    yield* Ref.set(typed, words.typed);
    yield* source.changed(heard.correction || words.typed);
    return true;
  });

  const onSource = Effect.fn("TandemSession.onSource")(function* (event: SourceEvent) {
    if (event.kind === "asked") return;
    if (event.kind === "wake") {
      if ((yield* SubscriptionRef.get(state)).board.listening !== "sleeping") return;
      yield* edit((now) => TandemBoardLogic.withListening(now, "listening"));
      yield* tell(CALLED_BACK);
      yield* PubSub.publish(outputs, { kind: "listen", state: "listening" });
      return;
    }
    yield* edit((now) => TandemBoardLogic.withPath(now, "thread")).pipe(
      Effect.andThen(settleHeld(null)),
      lock.withPermits(1),
    );
    const words = yield* Ref.getAndSet(unread, undefined);
    // Words still being said reach the thread whole, as its own draft or finished request.
    if (words?.final === true) {
      yield* PubSub.publish(outputs, { kind: "last-resort", text: words.text });
    }
  });
  yield* source.events.pipe(Stream.runForEach(onSource), Effect.forkScoped);

  yield* bubbles.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event.kind === "started") yield* queue.admit(event.threadId);
        const now = yield* SubscriptionRef.get(state);
        const bubble = TandemBoardLogic.bubbleOfThread(now, event.threadId);
        if (bubble === undefined || !TandemBoardLogic.isOwned(bubble)) return;
        const label = `${bubble.id} (${bubble.goal})`;
        switch (event.kind) {
          case "stepped":
            if (now.work.get(bubble.id)?.stepped !== true) {
              yield* SubscriptionRef.set(state, TandemBoardLogic.stepped(now, bubble.id));
            }
            return;
          case "started":
            yield* SubscriptionRef.set(state, TandemBoardLogic.resumed(now, bubble, event.own));
            return;
          case "changed-code":
            yield* bubbles.promote(event.threadId).pipe(warnPromote(event.threadId));
            return;
          case "promoted": {
            const applied = TandemBoardLogic.promoted(now, bubble, yield* nowIso);
            yield* SubscriptionRef.set(state, applied.state);
            yield* carryOut(applied.effects, false);
            return;
          }
          case "needs-user":
            yield* SubscriptionRef.set(state, TandemBoardLogic.needsUser(now, bubble));
            yield* tell(`${label} is waiting for the user's ${event.what}`);
            return;
          case "run": {
            const status =
              event.status === "completed"
                ? "Done"
                : event.status === "failed"
                  ? "Failed"
                  : event.status === "interrupted" || event.status === "cancelled"
                    ? "Stopped"
                    : undefined;
            if (status === undefined || bubble.status === status) return;
            yield* SubscriptionRef.set(state, TandemBoardLogic.landed(now, bubble.id, status));
            yield* queue.unfavour(event.threadId);
            yield* tell(
              event.limit === undefined
                ? `${label}: ${status.toLowerCase()}`
                : `${label} stopped: its model reached its usage limit${
                    event.limit.resetAt === null ? "" : `, which resets at ${event.limit.resetAt}`
                  }`,
            );
          }
        }
      }).pipe(lock.withPermits(1)),
    ),
    Effect.forkScoped,
  );

  yield* queue.views.pipe(
    Stream.runForEach((view) =>
      edit((now) => TandemBoardLogic.withScreen(now, view)).pipe(lock.withPermits(1)),
    ),
    Effect.forkScoped,
  );

  /** A bubble can act before the board has heard that its thread exists. */
  const recorded = (threadId: ThreadId) =>
    Effect.raceFirst(
      SubscriptionRef.changes(state).pipe(
        Stream.filter((now) => TandemBoardLogic.bubbleOfThread(now, threadId) !== undefined),
        Stream.runHead,
      ),
      SubscriptionRef.changes(launching).pipe(
        Stream.filter((count) => count === 0),
        Stream.runHead,
      ),
    );

  yield* approvals.serve({
    declined: (approvalId) => edit((now) => TandemBoardLogic.declined(now, approvalId)),
    check: Effect.fn("TandemSession.mayStep")(function* (call) {
      if (!(yield* on)) return "free";
      let now = yield* SubscriptionRef.get(state);
      if (TandemBoardLogic.bubbleOfThread(now, call.threadId) === undefined) {
        if (!(yield* bubbles.isBubble(call.threadId))) return "free";
        yield* recorded(call.threadId);
        now = yield* SubscriptionRef.get(state);
      }
      const bubble = TandemBoardLogic.bubbleOfThread(now, call.threadId);
      if (bubble === undefined) return "off-board";
      if (!TandemBoardLogic.isOwned(bubble)) return "free";
      const answer = TandemBoardLogic.mayDo(now, bubble.id, call.action);
      if (answer === "approved") return "approved";
      // A yes that is still being heard needs no question; the bubble is told once it counts.
      if (answer === "refused") {
        yield* tell(wantsApproval(bubble, call));
        yield* source.changed(true);
      }
      return "refused";
    }),
  });

  const workingBubbles = Effect.map(SubscriptionRef.get(state), ({ board }) =>
    board.bubbles.filter((bubble) => TandemBoardLogic.isOwned(bubble) && bubble.state !== "landed"),
  );
  const threadsOf = (working: ReadonlyArray<TandemBubble>) =>
    working.flatMap(({ threadId }) => (threadId === null ? [] : [threadId]));

  return TandemSession.of({
    on,
    hear,
    opened: Effect.gen(function* () {
      if (!(yield* on)) return;
      yield* edit((now) => TandemBoardLogic.withPath(now, source.path));
      yield* Effect.forkIn(bubbles.warm, scope);
      yield* source.warm;
    }),
    screen: Effect.fn("TandemSession.screen")((summary) => Ref.set(screenLine, summary)),
    reported: Effect.fn("TandemSession.reported")(function* (threadId, text) {
      const now = yield* SubscriptionRef.get(state);
      const bubble = TandemBoardLogic.bubbleOfThread(now, threadId);
      if (bubble === undefined) return;
      yield* SubscriptionRef.set(state, TandemBoardLogic.reported(now, bubble.id, text));
      yield* tell(`${bubble.id} (${bubble.goal}) told the user: ${text}`);
      // It may say that a step is ready, which only the orchestrator can approve or ask about.
      yield* source.changed(false);
    }, lock.withPermits(1)),
    told: Effect.fn("TandemSession.told")(function* (text, aloud) {
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(told, (before) => TandemRelevance.tell(text, { aloud, at }, before));
    }),
    taskNews: Effect.fn("TandemSession.taskNews")(function* ({ task, threadId, ...said }) {
      const now = yield* nowIso;
      yield* edit((current) =>
        TandemBoardLogic.taskNews(current, { ...task, threadId }, said, now),
      );
      yield* tell(`Task ${task.id} (${task.title}): ${said.finding}`);
    }, lock.withPermits(1)),
    noted: tell,
    listens: Effect.fn("TandemSession.listens")(function* (listening) {
      const before = (yield* SubscriptionRef.get(state)).board.listening;
      yield* edit((now) => TandemBoardLogic.withListening(now, listening));
      if (listening === before) return;
      if (listening === "sleeping") yield* settleHeld(null).pipe(lock.withPermits(1));
      if (listening === "listening") yield* tell(CALLED_BACK);
      if (listening === "off")
        yield* tell("The person closed the microphone: they are done talking.");
    }),
    pop: Effect.fn("TandemSession.pop")(function* (bubbleId) {
      const applied = TandemBoardLogic.applyDecision(
        yield* SubscriptionRef.get(state),
        {
          id: `pop:${bubbleId}`,
          heard: TandemTranscript.heardOf(yield* Ref.get(transcript), startedAt),
          actions: [{ kind: "pop", bubbleId, why: "The user closed it." }],
        },
        { now: yield* nowIso, rewritten: new Set() },
      );
      yield* SubscriptionRef.set(state, applied.state);
      yield* carryOut(applied.effects, true);
    }, lock.withPermits(1)),
    promote: Effect.fn("TandemSession.promote")(function* (named) {
      let threadId: ThreadId;
      if ("threadId" in named) {
        // Also one the board lost when the server restarted.
        threadId = named.threadId;
      } else {
        const bubble = (yield* SubscriptionRef.get(state)).board.bubbles.find(
          (one) => one.id === named.bubbleId,
        );
        if (bubble === undefined) return false;
        if (bubble.threadId === null) {
          yield* edit((now) => TandemBoardLogic.promoteOnceLaunched(now, bubble.id));
          return true;
        }
        threadId = bubble.threadId;
      }
      yield* bubbles
        .promote(threadId)
        .pipe(Effect.mapError(({ reason }) => new DesktopControlUnavailableError({ reason })));
      return true;
    }),
    workingThreads: Effect.map(workingBubbles, threadsOf),
    stop: Effect.gen(function* () {
      yield* source.stop;
      const working = yield* workingBubbles;
      yield* edit((now) =>
        working.reduce(
          (next, bubble) => TandemBoardLogic.landed(next, bubble.id, "Stopped"),
          TandemBoardLogic.withdrawHeld(now),
        ),
      );
      yield* Effect.forEach(threadsOf(working), (threadId) => queue.drop(threadId, "stopped"), {
        discard: true,
      });
      yield* Effect.forEach(
        threadsOf(working),
        (threadId) => bubbles.interrupt(threadId, "The user stopped Tandem."),
        { concurrency: "unbounded", discard: true },
      );
      if (working.length > 0) yield* tell("The user stopped every bubble.");
    }).pipe(lock.withPermits(1)),
    board: Effect.map(SubscriptionRef.get(state), ({ board }) => board),
    boards: SubscriptionRef.changes(state).pipe(
      Stream.map(({ board }) => board),
      Stream.changesWith((a, b) => a.revision === b.revision),
    ),
    outputs: Stream.fromPubSub(outputs),
  });
});

const unavailable = new DesktopControlUnavailableError({
  reason: "Tandem's live session is not available on this server.",
});

/** Runs a client's request on the session, for a server that may have none. */
export const fromOption = <A, E, R>(
  session: Option.Option<TandemSession["Service"]>,
  use: (session: TandemSession["Service"]) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | DesktopControlUnavailableError, R> =>
  Option.isNone(session) ? Effect.fail(unavailable) : use(session.value);

export const layer = Layer.effect(TandemSession, make).pipe(
  Layer.provideMerge(Layer.merge(TandemQueue.layer, TandemApprovals.layer)),
  Layer.provide(
    Layer.mergeAll(
      TandemBubbles.layer.pipe(Layer.provide(TandemTaskLedger.layer)),
      TandemFallbackSource.layer,
      TandemSessionLog.layer,
      DecisionEngine.layer.pipe(
        Layer.provide(Kev.layer.pipe(Layer.provide(FetchHttpClient.layer))),
        Layer.provide(KevBinding.layerLive),
      ),
    ),
  ),
);
