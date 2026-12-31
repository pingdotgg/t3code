/**
 * Tandem's live session (docs/internals/26_tandem-turns-redesign.md): holds the words being said, in
 * memory only, and the bubble board, and carries out what a decision source makes of them.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type {
  TandemAction,
  TandemBoard,
  TandemIrreversibleAction,
  TandemListeningState,
} from "@t3tools/contracts/tandemSession";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import type { Tried } from "./TandemApprovalRecords.ts";
import * as TandemApprovals from "./TandemApprovals.ts";
import * as TandemBoardLogic from "./TandemBoard.ts";
import * as TandemBubbleEvents from "./TandemBubbleEvents.ts";
import * as TandemBubbles from "./TandemBubbles.ts";
import * as TandemCallSource from "./TandemCallSource.ts";
import * as TandemConflict from "./TandemConflict.ts";
import type { Answer, DecisionSource, Situation, SourceEvent } from "./TandemDecisionSource.ts";
import * as TandemHandover from "./TandemHandover.ts";
import * as TandemObserver from "./TandemObserver.ts";
import * as TandemQueue from "./TandemQueue.ts";
import * as TandemReading from "./TandemReading.ts";
import * as TandemFallbackSource from "./TandemFallbackSource.ts";
import {
  CALLED_BACK,
  sentenceEnded,
  leftBoard,
  recentText,
  STOPPED,
  STOPPED_SINCE,
  spokeInstead,
  stoppedDuring,
  wantsApproval,
  withApprovals,
} from "./TandemRules.ts";
import * as TandemRefusals from "./TandemRefusals.ts";
import * as TandemRelevance from "./TandemRelevance.ts";
import * as TandemReplies from "./TandemReplies.ts";
import * as TandemScreenLine from "./TandemScreenLine.ts";
import * as TandemSessionLog from "./TandemSessionLog.ts";
import * as TandemStop from "./TandemStop.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";
import * as TandemThreadPath from "./TandemThreadPath.ts";
import * as TandemTranscript from "./TandemTranscript.ts";
import * as TandemUnread from "./TandemUnread.ts";
import * as TandemYesQuestion from "./TandemYesQuestion.ts";

/** What the pill does for the session. */
export type SessionOutput =
  | { readonly kind: "reply"; readonly text: string; readonly subjectChanged: boolean }
  | { readonly kind: "listen"; readonly state: TandemListeningState }
  /** No source can decide, so the pill's thread takes what was just said. */
  | {
      readonly kind: "last-resort";
      readonly text: string;
      readonly sessionNote?: string;
    }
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
    readonly hear: (words: TandemReading.Words) => Effect.Effect<boolean>;
    /** The pill opened: gets a source ready, trying again after a failure. */
    readonly opened: Effect.Effect<void>;
    /** Takes one line about the screen, for the next decision, and the utterance it is read for. */
    readonly screen: (
      look: Effect.Effect<string | undefined>,
      utterance?: string,
    ) => Effect.Effect<void>;
    readonly joined?: (thread: TandemThreadPath.PillThread) => Effect.Effect<void>;
    /** A turn of the pill's thread ended, so the call may take the microphone now. */
    readonly turnEnded?: Effect.Effect<void>;
    /** For the pill's thread, which gets utterances whole: a Stop during them, and what bubbles did. */
    readonly note?: (utterances: ReadonlyArray<string>) => Effect.Effect<string | undefined>;
    /** A bubble or the pill's thread told the user something, in a turn asked for at that time. */
    readonly reported: (
      threadId: ThreadId,
      text: string,
      requestedAt?: number,
    ) => Effect.Effect<void>;
    /** A thread begins to say this aloud. */
    readonly telling?: (threadId: ThreadId, text: string) => Effect.Effect<void>;
    /** Tandem told the user this. Said aloud, the microphone may hear it too. */
    readonly told: (text: string, aloud: boolean) => Effect.Effect<void>;
    readonly taskNews: (news: TaskNews) => Effect.Effect<void>;
    /** One line of news for the next decision, and the bubble it is about. */
    readonly noted: (line: string, bubbleId?: string) => Effect.Effect<void>;
    /** Ends one bubble, as the user asked from a client. */
    readonly pop: (bubbleId: string) => Effect.Effect<void>;
    /** Makes one bubble a normal thread; false when the board has no bubble by that id. */
    readonly promote: (
      bubble: { readonly bubbleId: string } | { readonly threadId: ThreadId },
    ) => Effect.Effect<boolean, DesktopControlUnavailableError>;
    /** What the pill's microphone does now, whoever changed it. */
    readonly listens: (state: TandemListeningState) => Effect.Effect<void>;
    /** The bubbles' threads, whatever the board says of them, as a finished one can have a turn queued. */
    readonly workingThreads: Effect.Effect<ReadonlyArray<ThreadId>>;
    /** Stops what every bubble is doing; they stay on the board. */
    readonly stop: Effect.Effect<void>;
    readonly board: Effect.Effect<TandemBoard>;
    /** The board now, then after every change. */
    readonly boards: Stream.Stream<TandemBoard>;
    /** The board with what clients don't get, for telemetry. */
    readonly states?: Stream.Stream<TandemBoardLogic.SessionState>;
    readonly outputs: Stream.Stream<SessionOutput>;
    /** The cluster call, for a pill whose helper can hold its connection. */
    readonly call?: Pick<TandemCallSource.CallSource, "take" | "lines" | "gone">;
  }
>()("t3/desktopControl/TandemSession") {}

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const bubbles = yield* TandemBubbles.TandemBubbles;
  const fallback = yield* TandemFallbackSource.TandemFallback;
  const calls = yield* TandemCallSource.TandemCall;
  const engine = yield* DecisionEngine.DecisionEngine;
  const log = yield* TandemSessionLog.TandemSessionLog;
  const queue = yield* TandemQueue.TandemQueue;
  const approvals = yield* TandemApprovals.TandemApprovals;
  const scope = yield* Effect.scope;
  const startedAt = yield* Clock.currentTimeMillis;

  const state = yield* SubscriptionRef.make(TandemBoardLogic.emptyState("fallback"));
  const outputs = yield* PubSub.unbounded<SessionOutput>();
  const transcript = yield* Ref.make(TandemTranscript.EMPTY_TRANSCRIPT);
  const screenLine = yield* TandemScreenLine.make;
  const thread = yield* TandemThreadPath.make;
  const handover = yield* TandemHandover.make;
  const news = yield* Ref.make<ReadonlyArray<string>>([]);
  const replies = yield* TandemReplies.make;
  const refusals = yield* TandemRefusals.make;
  /** The words that no decision has read. */
  const unread = yield* Ref.make(TandemUnread.NOTHING_UNREAD);
  const typed = yield* Ref.make(false);
  const told = yield* Ref.make(TandemRelevance.NOTHING_TOLD);
  /** When the utterance being said began. */
  const speech = yield* Ref.make({ id: "", startedAt: 0 });
  /** The newest version taken of each utterance, by who counted it. */
  const versions = yield* Ref.make<ReadonlyArray<TandemReading.Version>>([]);
  /** The last change worth a decision. */
  const worth = yield* Ref.make({ id: "", rev: 0 });
  /** Messages typed so far. */
  const typedCount = yield* Ref.make(0);
  /** The utterance with a yes that an answer left out while it went on. */
  const leftOut = yield* Ref.make<string | undefined>(undefined);
  /** When a step of each kind was last known to wait for an answer. */
  const waitedAt = yield* Ref.make<ReadonlyMap<TandemIrreversibleAction, number>>(new Map());
  const asked = yield* Ref.make<TandemReading.Asked | undefined>(undefined);
  const stop = yield* TandemStop.make;
  const yesQuestion = yield* TandemYesQuestion.make(fallback.chat(TandemYesQuestion.INSTRUCTIONS));
  /** The last Stop that the board shows. */
  const shownStop = yield* Ref.make(-Infinity);
  /** Each version of its words that the cluster call can decide on. */
  const callWords = yield* Ref.make<ReadonlyArray<TandemReading.CallWords>>([]);
  /** The call has decided on every spoken word before this one. */
  const decidedTo = yield* Ref.make(0);
  const accountChanges = yield* Ref.make(0);
  /** The utterances that began under another account. */
  const othersWords = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** Whether a steer that is on its way is a conflict, by the call's decision id. */
  const judging = yield* Ref.make(new Map<string, Fiber.Fiber<string | undefined>>());
  /** The first word that was rewritten since approvals that wait for their words were last looked at. */
  const rewrittenFrom = yield* Ref.make<number | null>(null);
  const handed = yield* Ref.make<ReadonlyArray<TandemReading.Handed>>([]);
  const decisions = yield* Ref.make<ReadonlyArray<TandemReading.MadeDecision>>([]);
  const decisionCount = yield* Ref.make(0);
  /** Bubbles whose thread the board has not heard of yet. */
  const launching = yield* SubscriptionRef.make(0);
  // Decisions, thread events and commands change the board one at a time.
  const lock = yield* Semaphore.make(1);
  const lastStop = Effect.all({ at: stop.at, cuts: stop.cuts });

  const on = settings.getSettings.pipe(
    Effect.map((current) => current.enableDesktopControl && current.tandemLiveSession),
    Effect.orElseSucceed(() => false),
  );
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  /** News for whoever decides next: the call takes it at once, as a report on its bubble. */
  const tell = Effect.fnUntraced(function* (line: string, bubbleId?: string) {
    yield* replies.newsCame;
    if ((yield* call.live) === undefined) return yield* Ref.update(news, (all) => [...all, line]);
    if (bubbleId === undefined) return;
    yield* Ref.update(handed, (all) => [...all, { line, bubbleId, asks: false }]);
    yield* call.tell({ type: "report", bubbleId, text: line });
  });
  /** News somebody has to decide on now. The helper tells the call nothing while the microphone is off. */
  const consult = Effect.fnUntraced(function* (
    line: string,
    bubbleId: string,
    refused?: Tried,
    /** A call that doesn't answer it is given up. */
    answerDue = refused !== undefined,
  ) {
    yield* replies.newsCame;
    const { listening } = (yield* SubscriptionRef.get(state)).board;
    const byCall = listening !== "off" && (yield* call.answers);
    if (refused !== undefined) {
      const callId = byCall ? yield* call.live : undefined;
      const toldTo = (yield* Ref.get(callWords)).findLast((one) => one.callId === callId);
      yield* refusals.tried({ ...refused, bubbleId, line, toldTo });
    }
    if (byCall) {
      const one = { line, bubbleId, asks: true, refused: refused?.step.action };
      yield* Ref.update(handed, (all) => [...all, one]);
      yield* call.tell({ type: "report", bubbleId, text: line });
      if (answerDue) yield* call.awaits;
      return true;
    }
    yield* Ref.update(news, (all) => [...all, line]);
    yield* source.changed(refused !== undefined);
    return false;
  });
  /** Since when each question is in front, as an earlier yes is no answer to it. */
  const askedSince = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const noteQuestions = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    const open = TandemBoardLogic.openQuestions(yield* SubscriptionRef.get(state));
    yield* Ref.update(askedSince, (all) => new Map(open.map((id) => [id, all.get(id) ?? at])));
  });

  /** What is said now can answer the steps that wait now, also once they are gone. */
  const noteWaiting = Effect.fnUntraced(function* (at: number) {
    const kinds = TandemBoardLogic.waitingKinds(yield* SubscriptionRef.get(state));
    return yield* Ref.updateAndGet(
      waitedAt,
      (all) => new Map([...all, ...kinds.map((kind) => [kind, at] as const)]),
    );
  });

  /** Any change can end a step that waits, as a No on its card does. */
  const edit = (change: (state: TandemBoardLogic.SessionState) => TandemBoardLogic.SessionState) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap(noteWaiting),
      Effect.andThen(SubscriptionRef.update(state, change)),
      Effect.andThen(noteQuestions),
    );

  const situation = Effect.fnUntraced(function* (fresh: boolean): Effect.fn.Return<Situation> {
    const now = yield* Clock.currentTimeMillis;
    const words = yield* Ref.get(transcript);
    const heard = TandemTranscript.heardOf(words, startedAt);
    const decided = yield* Ref.get(decidedTo);
    const callId = yield* call.live;
    const count = TandemTranscript.wordCount(words);
    const open = yield* Ref.get(unread);
    const stopNow = yield* lastStop;
    // Not from Stop itself, which waits for the board, and a decision can hold that for seconds.
    const toldStop = (yield* Ref.get(asked))?.stoppedAt ?? -Infinity;
    yield* Ref.update(unread, TandemUnread.asked);
    const knows = yield* replies.knows;
    const about = callId === undefined ? "all" : open.mac?.typed === true ? "typed" : "news";
    yield* Ref.set(asked, {
      // Typed words never change, whatever the call still makes of the spoken ones.
      heard: about === "typed" ? { ...heard, settled: count, tentative: false } : heard,
      words: count,
      typed: yield* Ref.get(typed),
      changedFrom: null,
      about,
      stoppedAt: stopNow.at,
      listening: (yield* SubscriptionRef.get(state)).board.listening,
      typedCount: yield* Ref.get(typedCount),
      knows,
    });
    const { shown, ...recent } = TandemTranscript.recentWords(
      words,
      now,
      { stop: stopNow, keep: TandemUnread.firstOf(open), also: TandemUnread.owed(open) },
      (index, source) =>
        (index < decided && !source.startsWith("typed:")) ||
        (callId !== undefined && source.startsWith(`${callId}:`)),
    );
    const changed = yield* Ref.getAndSet(news, []);
    yield* refusals.read(changed);
    return {
      heard,
      spokenAt: open.mac?.typed === false ? startedAt + heard.audioMs : undefined,
      packet: {
        board: (yield* SubscriptionRef.get(state)).board,
        ...recent,
        screen: yield* screenLine.summary,
        thread: yield* thread.talk(fresh, shown),
        replied: yield* replies.lastSince(Math.max(stopNow.at, now - TandemTranscript.WINDOW_MS)),
        changed: stopNow.at > toldStop ? [STOPPED, ...changed] : changed,
      },
    };
  });
  const carryOut = (effects: ReadonlyArray<TandemBoardLogic.SessionEffect>, finished: boolean) =>
    Effect.forEach(withApprovals(effects), (effect) => perform(effect, finished), {
      discard: true,
    });

  /** Whether the turns it ends are known. Nothing waits for them to end, as one may never. */
  const cancel = Effect.fnUntraced(function* (threadId: ThreadId) {
    const turns = yield* bubbles.interrupt(threadId, "The user stopped Tandem.");
    yield* Effect.forkIn(turns.cancel, scope, { startImmediately: true });
    return turns.known;
  });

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
            screen: yield* screenLine.readFor((yield* Ref.get(speech)).id),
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
                if (bubble?.state === "landed") yield* cancel(threadId);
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
          const next = effect.approved === true ? "approved" : undefined;
          yield* queue.favour(effect.threadId, "correction", next);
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
        yield* bubbles
          .promote(effect.threadId)
          .pipe(TandemBubbleEvents.warnPromote(effect.threadId));
        return;
      case "log":
        yield* tell(leftBoard(effect.entry));
        yield* log.append(effect.entry);
        return;
      case "reply":
      case "listen":
        yield* PubSub.publish(outputs, effect);
        return;
    }
  });

  const judge = Effect.fn("TandemSession.judge")(function* (bubbleId: string, newWords: string) {
    const bubble = (yield* SubscriptionRef.get(state)).board.bubbles.find(
      (candidate) => candidate.id === bubbleId,
    );
    return bubble && (yield* TandemConflict.judge(engine, bubble, newWords));
  });

  /** The call names a steer before it has written it, and judging takes about as long. */
  const steering = Effect.fnUntraced(function* (decisionId: string, bubbleId: string) {
    const said = (yield* Ref.get(unread)).call?.text;
    if (said === undefined) return;
    const verdict = yield* Effect.forkIn(judge(bubbleId, said), scope);
    yield* Ref.set(judging, new Map([[`${decisionId}/${bubbleId}`, verdict]]));
  });

  const judged = (from: Answer["from"]) =>
    Effect.fnUntraced(function* (action: TandemAction) {
      if (action.kind !== "steer") return action;
      const early = from && (yield* Ref.get(judging)).get(`${from.id}/${action.bubbleId}`);
      const choice = yield* early ? Fiber.join(early) : judge(action.bubbleId, action.text);
      return choice === "addition" ? { ...action, kind: "add" as const } : action;
    });

  /** Under the lock: approvals that waited for words which changed were none. */
  const dropRewritten = Effect.gen(function* () {
    const from = yield* Ref.getAndSet(rewrittenFrom, null);
    if (from !== null) yield* edit((now) => TandemBoardLogic.rewritten(now, from));
  });

  /** The sentences the call was asked to read to their end, by approval. */
  const rereading = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** The fallback was told of one instead, as the microphone is off. */
  const toReread = yield* Ref.make<string | undefined>(undefined);
  /** The call knows no end of a sentence that says nothing new, so it is told. */
  const askToReread = Effect.fnUntraced(function* (
    endOf: (word: number) => ReturnType<typeof TandemTranscript.endOf>,
    sentence: (word: number) => string,
  ) {
    const parts = TandemBoardLogic.partlyRead(yield* SubscriptionRef.get(state), endOf);
    const keyOf = (one: (typeof parts)[number]) => `${one.id} ${one.end}`;
    const asked = yield* Ref.getAndSet(rereading, new Set(parts.map(keyOf)));
    const due = parts.filter((part) => !asked.has(keyOf(part)));
    // Two steps of one bubble can be in one sentence, which is told once.
    for (const [line, one] of new Map(
      due.map((part) => [sentenceEnded(part.bubbleId, sentence(part.end - 1)), part] as const),
    )) {
      const byCall = yield* consult(line, one.bubbleId, undefined, true);
      if (!byCall) yield* Ref.set(toReread, line);
    }
  });

  /** Under the lock: approvals that waited for their words or for the end of a sentence. */
  const settleHeld = Effect.fnUntraced(function* (byFallback = false) {
    yield* dropRewritten;
    const now = yield* SubscriptionRef.get(state);
    if (!TandemBoardLogic.hasHeld(now)) return;
    const read = (yield* Ref.get(decisions)).findLast((one) => one.onAll && !one.rewritten);
    const more = yield* Ref.get(unread);
    // An answer that came meanwhile did not read these, though it counts them.
    const first = TandemUnread.firstOf(more);
    const words = yield* Ref.get(transcript);
    const endOf = (word: number) => TandemTranscript.endOf(words, word);
    const sentence = (word: number) => TandemTranscript.utteranceWith(words, word);
    const line = yield* Ref.get(toReread);
    const wasReread = line !== undefined && !(yield* Ref.get(news)).includes(line) && byFallback;
    if (wasReread) yield* Ref.set(toReread, undefined);
    // A call that is gone reads nothing again.
    const isOver = wasReread || (read?.byCall === true && !(yield* call.answers));
    const rereads = isOver ? undefined : read?.rereads;
    const applied = TandemBoardLogic.settle(now, {
      settled: TandemTranscript.heardOf(words, startedAt).settled,
      endOf,
      sentence,
      readTo: first === undefined ? undefined : Math.min(read?.words ?? 0, first),
      decidedTo: read?.words,
      rereads,
      over: now.board.listening === "sleeping" || now.board.path === "thread",
    });
    yield* SubscriptionRef.set(state, applied.state);
    yield* noteQuestions;
    yield* carryOut(applied.effects, false);
    if (read?.byCall === true && first === undefined) yield* askToReread(endOf, sentence);
    yield* Effect.forEach(applied.questions, (one) =>
      // Forked, as it takes a second and the board goes on meanwhile.
      askIfMeant(one, TandemTranscript.saidFrom(words, one.held.words - 1)).pipe(
        Effect.forkIn(scope),
      ),
    );
  });

  const askIfMeant = Effect.fn("TandemSession.askIfMeant")(function* (
    question: TandemBoardLogic.Question,
    said: string,
  ): Effect.fn.Return<void> {
    const stoppedAt = yield* stop.at;
    const meant = yield* yesQuestion.ask(question.step, said).pipe(
      // Its words are given back however it ended, or that step could never be approved by them.
      Effect.catchCause(() =>
        Effect.logWarning("Tandem's question about a yes crashed").pipe(Effect.as(undefined)),
      ),
    );
    yield* Effect.gen(function* () {
      yield* dropRewritten;
      if ((yield* stop.at) !== stoppedAt) return;
      const words = yield* Ref.get(transcript);
      // What they said meanwhile can take it back, as in "yes" and then "actually no".
      if (TandemTranscript.saidFrom(words, question.held.words - 1) !== said) {
        const read = (yield* Ref.get(decisions)).findLast((one) => one.onAll && !one.rewritten);
        yield* edit((now) => TandemBoardLogic.reopened(now, question, read?.words ?? 0));
        return yield* settleHeld();
      }
      const applied = TandemBoardLogic.answered(
        yield* SubscriptionRef.get(state),
        question,
        meant,
        said,
      );
      yield* SubscriptionRef.set(state, applied.state);
      yield* noteQuestions;
      yield* carryOut(applied.effects, false);
    }).pipe(lock.withPermits(1));
  });

  /** A call's question can't be dated, so it counts as knowing all that the call was told. */
  const withoutOldReply = Effect.fnUntraced(function* (
    effects: ReadonlyArray<TandemBoardLogic.SessionEffect>,
    { words, changedFrom }: Pick<TandemReading.Basis, "words" | "changedFrom">,
    question?: TandemReading.Asked,
  ) {
    const reply = effects.findLast((effect) => effect.kind === "reply");
    if (reply === undefined) return effects;
    const beside = question !== undefined && question.about !== "all";
    const read = Math.min(words, changedFrom ?? words);
    const verdict = yield* replies.judge(
      reply.text,
      // Beside each other, a call answers what is said and the fallback what is typed.
      question?.about === "all"
        ? read
        : beside
          ? question.typedCount
          : TandemTranscript.saidTo(yield* Ref.get(transcript), read),
      question?.knows ?? (yield* replies.knows),
      beside ? "beside" : "main",
    );
    if (verdict === "says") return effects;
    if (verdict !== "repeats") {
      const now = yield* SubscriptionRef.get(state);
      const speaker = verdict.threadId && TandemBoardLogic.bubbleOfThread(now, verdict.threadId);
      // A call hears news of bubbles only, and a reply it can't be asked for again is not held back.
      if (speaker === undefined && (yield* call.live) !== undefined) return effects;
      yield* replies.reported;
      yield* consult(spokeInstead(verdict.text), speaker?.id ?? "");
    }
    return effects.filter(({ kind }) => kind !== "reply");
  });

  /** Under the lock: a refused step ends as a question, unless the answer approved it. */
  const askRefused = Effect.fnUntraced(function* (
    before: TandemBoardLogic.SessionState,
    actions: ReadonlyArray<TandemAction>,
    from?: Answer["from"],
  ) {
    const now = yield* SubscriptionRef.get(state);
    yield* SubscriptionRef.set(state, yield* refusals.answered(before, now, actions, from));
    yield* noteQuestions;
  });

  /** The fallback answered. A yes that is still open by the end of its sentence is asked about then. */
  const askAtEnd = Effect.fnUntraced(function* (before: TandemBoardLogic.SessionState) {
    const words = yield* Ref.get(transcript);
    const [open] = TandemBoardLogic.heldYesEnds(yield* SubscriptionRef.get(state));
    if (open !== undefined) {
      yield* Ref.set(leftOut, undefined);
      const isOver = typeof TandemTranscript.endOf(words, open - 1) === "number";
      // Its end came while the model was still answering, with words that weren't worth a question.
      if (!isOver || (yield* Ref.get(unread)).mac !== undefined) return;
      const last = words.words[open - 1 - words.dropped];
      yield* Ref.set(worth, { id: last?.source ?? "", rev: words.rev });
      return yield* source.changed(true);
    }
    yield* noteLeftOut(before);
  });

  /** No answer holds this yes any more, so somebody is asked about it as its sentence ends. */
  const noteLeftOut = Effect.fnUntraced(function* (before: TandemBoardLogic.SessionState) {
    const words = yield* Ref.get(transcript);
    const [was] = TandemBoardLogic.heldYesEnds(before);
    if (was === undefined || TandemTranscript.endOf(words, was - 1) !== "open") return;
    yield* Ref.set(leftOut, words.words[was - 1 - words.dropped]?.source);
  });

  const decide = Effect.fn("TandemSession.decide")(function* (input: Answer) {
    const { from } = input;
    // Before this adds any: what was rewritten so far can only undo older ones.
    yield* dropRewritten;
    const fromFallback = yield* Ref.get(asked);
    const decided = yield* Effect.forEach(input.actions, judged(from));
    // Stop came first, or the call ended meanwhile and the fallback decides on these words.
    const stopNow = yield* lastStop;
    const stoppedAt = stopNow.at;
    if (
      from === undefined
        ? (fromFallback?.stoppedAt ?? stoppedAt) !== stoppedAt
        : !(yield* call.counts(from))
    )
      return;
    const byCall = from && TandemReading.readBy(yield* Ref.get(callWords), from);
    const basis = from === undefined ? fromFallback : byCall;
    const words = yield* Ref.get(transcript);
    const read = {
      heard: basis?.heard ?? TandemTranscript.heardOf(words, startedAt),
      words: basis?.words ?? TandemTranscript.wordCount(words),
      changedFrom: basis?.changedFrom ?? null,
    };
    const stale = TandemReading.reached(read.words, read.changedFrom);
    // The helper keeps what is said while Tandem sleeps to itself, so none of it can approve a step.
    const unheard =
      from !== undefined &&
      (byCall === undefined
        ? (yield* SubscriptionRef.get(state)).board.listening === "sleeping"
        : byCall.slept && byCall.rev < from.heard.rev);
    const { slip } = input;
    // Woken or put to sleep since the question: its answer rests on words from before that.
    const switched =
      from === undefined &&
      fromFallback !== undefined &&
      fromFallback.listening !== (yield* SubscriptionRef.get(state)).board.listening;
    const actions = decided.filter(
      ({ kind }) => !(unheard && kind === "approved") && !(switched && kind === "listen"),
    );
    if (from === undefined) {
      if (fromFallback !== undefined)
        yield* Ref.update(unread, (all) => TandemUnread.read(all, "mac", fromFallback));
    } else if (byCall !== undefined) {
      yield* Ref.update(unread, (all) => TandemUnread.read(all, "call", byCall));
      if (!stale) yield* Ref.update(decidedTo, (to) => Math.max(to, read.words));
    }
    const id = from
      ? `${from.callId}:${from.id}`
      : `d${yield* Ref.updateAndGet(decisionCount, (count) => count + 1)}`;
    const made = yield* Ref.get(decisions);
    // An instruction rests on all that was read, and on what was said since, as it may go on.
    const { mac, call: undecided, lost } = yield* Ref.get(unread);
    const typedOnly = from === undefined && fromFallback?.about === "typed";
    const settled =
      read.words <= read.heard.settled &&
      mac === undefined &&
      (undecided === undefined || typedOnly);
    // The call never read what was lost beside it, so no older word of theirs is enough.
    const lostAt = from === undefined ? undefined : lost?.at;
    const nowMs = yield* Clock.currentTimeMillis;
    const approving = TandemTranscript.cutAt(TandemTranscript.withoutPast(words), stopNow);
    const seen = yield* approvals.seen;
    const questionsSince = yield* Ref.get(askedSince);
    const context: TandemBoardLogic.ApplyContext = {
      now: yield* nowIso,
      rewritten: new Set(made.filter((one) => one.rewritten).map((one) => one.id)),
      ground: (quote, uses) =>
        TandemTranscript.groundOf(
          approving,
          quote,
          read.words,
          stoppedAt,
          uses,
          nowMs,
          lostAt,
          from !== undefined,
        ),
      yes: ({ words: end, at }) => {
        // The call says where in its audio the yes ended. Its words reach the session a little later.
        const latest = from === undefined ? at : Math.min(at, startedAt + read.heard.audioMs);
        return {
          seen: (approvalId) => seen(approvalId, latest),
          isEarly: (approvalId) => latest < (questionsSince.get(approvalId) ?? -Infinity),
          stale: TandemReading.reached(end, read.changedFrom),
          unsettled: end,
          read: Math.min(read.words, read.changedFrom ?? read.words),
        };
      },
      // Not for news or typed words, beside which another decides on what is said.
      readTo:
        from === undefined
          ? fromFallback?.about === "all"
            ? read.words
            : undefined
          : byCall?.words,
      stale: stale || unheard,
      confirms: from !== undefined,
      waitedAt: yield* noteWaiting(nowMs),
      ...(settled ? {} : { unsettled: read.words }),
      goesOn: ({ words: ends }) => {
        // Words that are gone by now are of a sentence that is long over.
        const end = ends <= words.dropped ? ends : TandemTranscript.endOf(words, ends - 1);
        // A quote that stops before words that could still change was given without those.
        const relied = Math.min(read.words, Math.max(ends, read.heard.settled));
        return typeof end === "number" && end <= relied ? undefined : { ends, read: relied };
      },
      refused: yield* refusals.open,
      saidBefore: TandemTranscript.saidBeforeLast(words, read.words),
      heardFrom: approving.words[0]?.at,
    };
    const before = yield* SubscriptionRef.get(state);
    const { board } = before;
    const applied = yield* SubscriptionRef.modify(state, (now) => {
      const decision = { id, heard: read.heard, actions, ...(slip === undefined ? {} : { slip }) };
      const next = TandemBoardLogic.applyDecision(now, decision, context);
      return [next, next.state];
    });
    yield* Ref.set(decisions, [
      ...made.slice(-50),
      {
        id,
        words: basis?.words ?? 0,
        rereads: read.heard.tentative ? read.heard.settled : undefined,
        byCall: from !== undefined,
        rewritten: from !== undefined && stale,
        onAll: from !== undefined || fromFallback?.about === "all",
      },
    ]);
    yield* Effect.logInfo("tandem.decision", {
      id,
      rev: basis?.heard.rev,
      actions: actions.map((action) => action.kind),
      bubbles: applied.state.board.bubbles.length,
    });
    if (applied.state.board.listening === "sleeping") {
      yield* Ref.update(callWords, TandemReading.dozeOff);
    }
    yield* handover.decided(board, applied.state.board, actions, read.words);
    if (from === undefined) yield* thread.talkRead;
    yield* carryOut(
      yield* withoutOldReply(applied.effects, read, from ? undefined : fromFallback),
      basis?.typed === true,
    );
    yield* settleHeld(from === undefined);
    yield* askRefused(before, actions, from);
    if (from !== undefined) {
      const unanswered = (yield* refusals.open).map(({ line }) => line);
      yield* Ref.update(handed, (all) =>
        all.filter(({ line, refused }) => refused !== undefined && unanswered.includes(line)),
      );
    }
    if (from === undefined && fromFallback?.about === "all") yield* askAtEnd(before);
    yield* PubSub.publish(outputs, { kind: "decided" });
    if (from === undefined) yield* call.settled;
  }, lock.withPermits(1));
  yield* SubscriptionRef.changes(state).pipe(
    Stream.map(
      ({ board }) => board.path === "call" && board.bubbles.some(TandemBoardLogic.asksUser),
    ),
    Stream.changes,
    Stream.runForEach((asking) => (asking ? yesQuestion.warm : Effect.void)),
    Effect.forkScoped,
  );
  const source: DecisionSource = yield* fallback.open(situation, decide);
  const call: TandemCallSource.CallSource = yield* calls.open({
    on: Stream.unwrap(
      Effect.map(settings.subscribeChanges, (changes) =>
        Stream.concat(
          Stream.fromEffect(on),
          Stream.mapEffect(changes, () => on),
        ),
      ),
    ).pipe(Stream.changes),
    board: Effect.map(SubscriptionRef.get(state), ({ board }) => board),
    boards: SubscriptionRef.changes(state).pipe(Stream.map(({ board }) => board)),
    start: Effect.gen(function* () {
      const open = yield* Ref.get(unread);
      if (open.mac !== undefined) return Option.none();
      const { path } = (yield* SubscriptionRef.get(state)).board;
      if (path === "thread" && !(yield* thread.isFree)) return Option.none();
      const others = yield* Ref.get(othersWords);
      // What was said under another account stays with the fallback and the pill's thread.
      const owed = TandemUnread.owed(open);
      const lost = owed?.said.some(({ id }) => others.has(id)) === true ? undefined : owed;
      // It reads what was lost as it begins.
      if (lost === owed) yield* Ref.set(unread, { ...open, lost: undefined });
      const heard = yield* Ref.get(transcript);
      const { shown, cut, ...words } = TandemTranscript.recentWords(
        heard,
        yield* Clock.currentTimeMillis,
        { stop: yield* lastStop, keep: TandemUnread.firstOf(open), also: lost },
        (_, source) => others.has(source),
      );
      return Option.some({
        screen: yield* screenLine.summaryUnder(yield* Ref.get(accountChanges)),
        recent: recentText({
          ...words,
          cut: cut?.filter(({ id }) => !others.has(id)),
          thread: yield* thread.talkForCall(shown),
        }),
      });
    }),
    accountChanged: Effect.gen(function* () {
      yield* Ref.update(accountChanges, (count) => count + 1);
      const { words } = yield* Ref.get(transcript);
      const { lost } = yield* Ref.get(unread);
      const ids = [...words.map(({ source }) => source), ...(lost?.said ?? []).map(({ id }) => id)];
      yield* Ref.set(othersWords, new Set(ids));
      yield* thread.accountChanged;
    }),
    decide,
    steering,
    event: (event) => onCall(event),
  });

  const isOld = (words: TandemReading.Words, path: TandemBoard["path"]) =>
    Ref.modify(versions, (all) => TandemReading.takeVersion(all, words, path === "thread"));

  const leaveThread = Effect.gen(function* () {
    if (yield* thread.leaves(source.recovered))
      yield* edit((now) => TandemBoardLogic.withPath(now, source.path));
  });

  const hear: TandemSession["Service"]["hear"] = Effect.fn("TandemSession.hear")(function* (words) {
    const at = yield* Clock.currentTimeMillis;
    // Speech recognition runs behind, so these can be the last words before Stop.
    const late = at - (words.quietMs ?? 0) <= (yield* stop.at);
    const { path, listening } = (yield* SubscriptionRef.get(state)).board;
    // Asleep, nothing said goes any further, not even into memory.
    const isNew = words.typed || listening === "sleeping" || (yield* stop.heard(words, late));
    const spoken = Effect.gen(function* () {
      const otherAccount = words.otherAccount || (yield* Ref.get(othersWords)).has(words.id);
      const cut = (yield* stop.cuts).get(words.id)?.before;
      return { ids: [words.id], text: words.text, otherAccount, cut };
    });
    const toThread = words.final || words.draft === true;
    if (yield* thread.has(words.id)) {
      if (!isNew) return true;
      if (toThread && (yield* thread.give(words))) yield* Effect.flatMap(spoken, thread.asked);
      return false;
    }
    if (path !== "thread" && words.draft === true) return true;
    if (path === "thread") yield* leaveThread;
    const { board } = yield* SubscriptionRef.get(state);
    if (yield* isOld(words, board.path)) return true;
    if (!words.typed && board.listening === "sleeping") return true;
    const { startedAt: began } = yield* Ref.updateAndGet(speech, (now) =>
      now.id === words.id ? now : { id: words.id, startedAt: at },
    );
    if (words.otherAccount) yield* Ref.update(othersWords, (ids) => new Set(ids).add(words.id));
    const utterance = TandemTranscript.split(words.text);
    const said = {
      utterance,
      startedAt: began,
      approvalWaits: board.bubbles.some(({ approval }) => approval !== undefined),
    };
    const lastTold = yield* Ref.get(told);
    const echo = !words.typed && TandemRelevance.isEcho(lastTold, { ...said, fresh: utterance });
    if (board.path === "thread") {
      if (echo || !isNew) return true;
      if (toThread && (yield* thread.give(words))) yield* Effect.flatMap(spoken, thread.asked);
      return false;
    }
    // A call that has ended can still have words on their way: they are the fallback's.
    const byCall =
      words.call !== undefined && words.call.callId === (yield* call.live) ? words.call : undefined;
    yield* noteWaiting(at);
    const heard = TandemTranscript.hear(yield* Ref.get(transcript), {
      ...words,
      at: at - (words.quietMs ?? 0),
      settled: byCall?.settled,
      keep: TandemUnread.firstOf(yield* Ref.get(unread)),
      // A yes that is being asked about isn't lost because they talk on.
      asked: TandemBoardLogic.askedYesFrom(yield* SubscriptionRef.get(state)),
    });
    yield* Ref.set(transcript, heard.transcript);
    yield* handover.heard(words.id, heard.transcript);
    if (isNew && !echo) yield* Effect.flatMap(spoken, thread.said);
    if (words.typed && heard.changedFrom !== null) yield* Ref.update(typedCount, (n) => n + 1);
    const from = heard.changedFrom;
    if (from !== null) {
      yield* Ref.update(decisions, (all) =>
        all.map((one) => (one.words > from ? { ...one, rewritten: true } : one)),
      );
      yield* Ref.update(decidedTo, (to) => Math.min(to, from));
      yield* replies.rewritten(from);
    }
    // An approval rests on neither words that changed nor words whose end was never heard.
    const lost = heard.cutFrom ?? from;
    if (lost !== null) {
      yield* Ref.update(rewrittenFrom, (one) => TandemReading.leastOf(one, lost));
      yield* Ref.update(asked, (one) =>
        one === undefined || one.about === "typed" ? one : TandemReading.without(one, lost),
      );
      yield* Ref.update(callWords, (all) => all.map((one) => TandemReading.without(one, lost)));
    }
    const asks =
      isNew &&
      from !== null &&
      (words.typed || !TandemRelevance.skips(lastTold, { ...said, fresh: heard.fresh }));
    if (byCall !== undefined) {
      const { rev } = heard.transcript;
      yield* Ref.update(callWords, (all) => [
        ...all.slice(-TandemReading.CALL_VERSIONS),
        {
          ...byCall,
          endedAt: at - (words.quietMs ?? 0) - startedAt,
          heard: TandemTranscript.heardOf(heard.transcript, startedAt),
          words: TandemTranscript.wordCount(heard.transcript),
          typed: false,
          changedFrom: null,
          slept: false,
        },
      ]);
      const needed = asks && heard.fresh.length > 0;
      yield* Ref.update(unread, (all) =>
        TandemUnread.heard(all, "call", words, rev, needed ? from : null),
      );
      yield* call.heard(byCall.rev, needed, at - (words.quietMs ?? 0));
      if (late) yield* call.stop;
    } else {
      const { rev } = heard.transcript;
      if (asks) yield* Ref.set(worth, { id: words.id, rev });
      yield* Ref.update(unread, (all) =>
        TandemUnread.heard(all, "mac", words, rev, asks ? from : null),
      );
    }
    // An approval must see that there is more to read, so this comes after both.
    const now = yield* SubscriptionRef.get(state);
    const wasLeftOut =
      words.final &&
      (yield* Ref.modify(leftOut, (id) => [id === words.id, id === words.id ? undefined : id]));
    const awaitsEnd =
      words.final && !words.typed && (wasLeftOut || TandemBoardLogic.hasHeldYes(now));
    if (TandemBoardLogic.hasHeld(now)) {
      // Forked: a decision can hold the board for a moment, and listening never waits for it.
      yield* settleHeld().pipe(lock.withPermits(1), Effect.forkIn(scope));
    }
    if (byCall !== undefined) return true;
    if (!asks) {
      const last = (yield* Ref.get(asked))?.heard;
      const { id, rev } = yield* Ref.get(worth);
      const reading = yield* Ref.get(asked);
      const readTo = Math.min(reading?.words ?? 0, reading?.changedFrom ?? Infinity);
      if (awaitsEnd && (wasLeftOut || readTo < TandemTranscript.wordCount(heard.transcript))) {
        // The sentence ended with words that weren't worth a question, and the yes waits for them.
        yield* Ref.set(worth, { id: words.id, rev: heard.transcript.rev });
        yield* source.changed(true);
      } else if (
        words.final &&
        // Something typed since can be what was last worth a question.
        (id === words.id || TandemBoardLogic.hasHeld(now)) &&
        last?.tentative === true &&
        last.rev >= rev
      ) {
        // The model may have waited for these words to settle, and no more are coming.
        yield* source.changed(false);
      }
      return true;
    }
    yield* Ref.set(typed, words.typed);
    yield* source.changed(heard.correction || words.typed || awaitsEnd);
    return true;
  });

  /** Which source has the words changes here, between two words, so each word has one. */
  const onCall = Effect.fn("TandemSession.onCall")(function* (event: SourceEvent) {
    const words = yield* Ref.get(transcript);
    const heard = TandemTranscript.heardOf(words, startedAt);
    if (event.kind === "live") {
      const callId = yield* call.live;
      if (callId === undefined) return;
      const { listening } = (yield* SubscriptionRef.get(state)).board;
      yield* Ref.update(callWords, (all) => [
        ...all,
        TandemReading.heardBefore(callId, heard, words, listening === "sleeping"),
      ]);
      return yield* edit((now) => TandemBoardLogic.withPath(now, call.path));
    }
    if (event.kind !== "failed") return yield* onSource(event);
    yield* edit((now) => TandemBoardLogic.withPath(now, source.path));
    const { board } = yield* SubscriptionRef.get(state);
    // The Mac hears those words again, unless its microphone is off: then a yes stays a question.
    if (board.listening === "off") {
      yield* Ref.update(transcript, TandemTranscript.cutOff);
      yield* edit((now) => TandemBoardLogic.rewritten(now, heard.settled));
    }
    const left = (yield* Ref.getAndUpdate(unread, TandemUnread.leftByCall)).call;
    // The call may not have decided on these.
    const open = yield* Ref.getAndSet(handed, []);
    yield* Ref.update(news, (all) => [...all, ...open.map(({ line }) => line)]);
    yield* settleHeld();
    if (!(yield* on)) return;
    if (left === undefined) {
      return yield* open.some(({ asks }) => asks) ? source.changed(true) : source.warm;
    }
    yield* Ref.set(worth, { id: left.id, rev: left.rev });
    yield* Ref.set(typed, false);
    yield* source.changed(true);
  }, lock.withPermits(1));

  const noteOn = Effect.fn("TandemSession.note")(function* (ids: ReadonlyArray<string>) {
    const cuts = yield* stop.cuts;
    const during = ids.flatMap((id) => cuts.get(id)?.before ?? []).map(stoppedDuring);
    const since = yield* thread.stopNote(ids);
    const notes = [
      ...(since ? [STOPPED_SINCE] : []),
      ...during,
      (yield* handover.already(ids, (yield* SubscriptionRef.get(state)).board)) ?? [],
    ].flat();
    return notes.length === 0 ? undefined : notes.join("\n\n");
  });

  const onSource = Effect.fn("TandemSession.onSource")(function* (event: SourceEvent) {
    if (event.kind === "asked" || event.kind === "live") return;
    if (event.kind === "wake") {
      if ((yield* SubscriptionRef.get(state)).board.listening !== "sleeping") return;
      yield* edit((now) => TandemBoardLogic.withListening(now, "listening"));
      yield* tell(CALLED_BACK);
      yield* PubSub.publish(outputs, { kind: "listen", state: "listening" });
      return;
    }
    if (event.kind === "undecided") {
      const last = (yield* Ref.get(asked))?.heard;
      if (last === undefined || last.rev < (yield* Ref.get(worth)).rev) return;
      // Nobody is deciding on these words now, so a call may, which is told them as it joins.
      const words = yield* Ref.get(transcript);
      yield* Ref.update(unread, (all) => TandemUnread.unreadable(all, words));
      yield* SubscriptionRef.get(state).pipe(
        Effect.tap(edit(TandemBoardLogic.unreadable)),
        Effect.tap(noteLeftOut),
        Effect.tap(() => settleHeld()),
        Effect.flatMap((before) => askRefused(before, [])),
        lock.withPermits(1),
      );
      return yield* call.settled;
    }
    const words = yield* Ref.get(transcript);
    if ((yield* call.live) === undefined) {
      yield* edit((now) => TandemBoardLogic.withPath(now, "thread")).pipe(
        Effect.andThen(settleHeld()),
        lock.withPermits(1),
      );
      // The thread has these words now, so nobody reads them again after a change back.
      yield* Ref.update(transcript, TandemTranscript.withoutWords);
    }
    const left = yield* Ref.getAndUpdate(unread, (all) => ({ call: all.call }));
    yield* call.settled;
    // Words still being said reach the thread whole, as its own draft or finished request.
    const requests = TandemUnread.undecided(left, words).filter(({ final }) => final);
    if (requests.length === 0) return;
    const ids = requests.map(({ id }) => id);
    const text = yield* thread.requestText(requests);
    const others = yield* Ref.get(othersWords);
    const cuts = yield* stop.cuts;
    for (const one of requests) {
      const [otherAccount, cut] = [others.has(one.id), cuts.get(one.id)?.before];
      yield* thread.asked({ ids: [one.id], text: one.text, at: one.at, otherAccount, cut });
    }
    const sessionNote = yield* noteOn(ids);
    yield* PubSub.publish(outputs, {
      kind: "last-resort",
      text,
      ...(sessionNote === undefined ? {} : { sessionNote }),
    });
  });
  yield* source.events.pipe(Stream.runForEach(onSource), Effect.forkScoped);

  const onBubble = TandemBubbleEvents.make({ state, bubbles, queue, tell, carryOut });
  yield* bubbles.events.pipe(
    Stream.runForEach((event) => onBubble(event).pipe(lock.withPermits(1))),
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
    undone: ({ threadId, action }) =>
      edit((now) => {
        const bubble = TandemBoardLogic.bubbleOfThread(now, threadId);
        return bubble ? TandemBoardLogic.undone(now, bubble.id, action) : now;
      }),
    declined: Effect.fnUntraced(function* (approvalId) {
      yield* refusals.declined(yield* SubscriptionRef.get(state), approvalId);
      const at = yield* Clock.currentTimeMillis;
      yield* edit((now) => TandemBoardLogic.declined(now, approvalId, at));
    }),
    check: Effect.fn("TandemSession.mayStep")(function* (step) {
      if (!(yield* on)) return "free";
      let now = yield* SubscriptionRef.get(state);
      if (TandemBoardLogic.bubbleOfThread(now, step.threadId) === undefined) {
        if (!(yield* bubbles.isBubble(step.threadId))) return "free";
        yield* recorded(step.threadId);
        now = yield* SubscriptionRef.get(state);
      }
      const bubble = TandemBoardLogic.bubbleOfThread(now, step.threadId);
      if (bubble === undefined) return "off-board";
      if (!TandemBoardLogic.isOwned(bubble)) return "free";
      const at = yield* Clock.currentTimeMillis;
      const stoppedAt = yield* stop.at;
      // A call that goes out ends its own question.
      yield* noteWaiting(at);
      // Checked and taken at once, or two bubbles could use the same yes.
      const tried = TandemRefusals.triedOf(bubble, step);
      const answer = yield* SubscriptionRef.modify(state, (now) => {
        const answer = TandemBoardLogic.mayDo(now, bubble.id, step.action, stoppedAt);
        if (answer !== "approved") return [answer, now];
        const taken = TandemBoardLogic.did(now, bubble.id, at, step.action);
        return [answer, TandemBoardLogic.wentOut(taken, bubble.id, tried.call)];
      });
      if (answer === "approved") yield* refusals.wentOut(bubble.id, tried.call);
      // Stopped work needs no question until it goes on, nor does a step whose yes is being heard.
      const isHeard =
        answer === "hearing" &&
        TandemBoardLogic.isHeard(yield* SubscriptionRef.get(state), bubble.id, tried);
      const calledOff = bubble.status === "Stopped" || stoppedAt > (yield* Ref.get(shownStop));
      if (answer !== "approved" && !isHeard && !calledOff) {
        yield* consult(wantsApproval(bubble, step), bubble.id, tried);
      }
      return answer === "approved" ? answer : "refused";
    }),
  });

  const threadsNow = Effect.map(SubscriptionRef.get(state), ({ board }) =>
    board.bubbles.flatMap((bubble) =>
      bubble.threadId === null || !TandemBoardLogic.isOwned(bubble) ? [] : [bubble.threadId],
    ),
  );
  /** The threads whose turns could not be read. */
  const cancelAll = Effect.flatMap(
    threadsNow,
    Effect.filter(
      (threadId) =>
        queue.drop(threadId, "stopped").pipe(
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.andThen(cancel(threadId)),
          Effect.map((known) => !known),
        ),
      { concurrency: "unbounded" },
    ),
  );

  return TandemSession.of({
    on,
    hear,
    opened: Effect.gen(function* () {
      if (!(yield* on)) return;
      yield* Effect.forkIn(bubbles.warm, scope);
      if ((yield* call.live) !== undefined) return;
      const { path } = (yield* SubscriptionRef.get(state)).board;
      if (path === "thread") yield* Effect.andThen(thread.tryAgain, leaveThread);
      yield* source.warm;
    }),
    joined: thread.joined,
    turnEnded: Effect.gen(function* () {
      const { path } = (yield* SubscriptionRef.get(state)).board;
      if (path === "thread" && (yield* thread.isFree)) yield* call.settled;
    }),
    note: noteOn,
    screen: Effect.fn("TandemSession.screen")(function* (look, utterance) {
      const account = yield* Ref.get(accountChanges);
      const summary = yield* look;
      if (summary === undefined) return;
      const isNew = yield* screenLine.read(summary, account, utterance);
      if (!isNew || account !== (yield* Ref.get(accountChanges))) return;
      yield* call.tell({ type: "screen", summary });
    }),
    reported: Effect.fn("TandemSession.reported")(function* (threadId, text, requestedAt) {
      const now = yield* SubscriptionRef.get(state);
      const bubble = TandemBoardLogic.bubbleOfThread(now, threadId);
      if (bubble === undefined) {
        yield* thread.answered(threadId, text, requestedAt);
      } else {
        yield* SubscriptionRef.set(state, TandemBoardLogic.reported(now, bubble.id, text));
        // It may say that a step is ready, which only the orchestrator can approve or ask about.
        yield* consult(`${bubble.id} (${bubble.goal}) told the user: ${text}`, bubble.id);
      }
      yield* replies.reported;
    }, lock.withPermits(1)),
    telling: replies.telling,
    told: Effect.fn("TandemSession.told")(function* (text, aloud) {
      if (aloud) yield* call.tell({ type: "spoke", text });
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(told, (before) => TandemRelevance.tell(text, { aloud, at }, before));
    }),
    taskNews: Effect.fn("TandemSession.taskNews")(function* ({ task, threadId, ...said }) {
      const now = yield* nowIso;
      yield* edit((current) =>
        TandemBoardLogic.taskNews(current, { ...task, threadId }, said, now),
      );
      yield* tell(
        `Task ${task.id} (${task.title}): ${said.finding}`,
        (yield* SubscriptionRef.get(state)).board.bubbles.find(({ taskId }) => taskId === task.id)
          ?.id,
      );
    }, lock.withPermits(1)),
    noted: tell,
    listens: Effect.fn("TandemSession.listens")(function* (listening) {
      yield* call.listening(listening !== "off");
      const before = (yield* SubscriptionRef.get(state)).board.listening;
      yield* edit((now) => TandemBoardLogic.withListening(now, listening));
      if (listening === before) return;
      if (listening === "sleeping") {
        yield* Ref.update(callWords, TandemReading.dozeOff);
        yield* settleHeld().pipe(lock.withPermits(1));
      }
      if (listening === "listening") yield* tell(CALLED_BACK);
      if (listening === "off")
        yield* tell("The person closed the microphone: they are done talking.");
    }),
    pop: Effect.fn("TandemSession.pop")(function* (bubbleId) {
      const saidBefore = yield* Clock.currentTimeMillis;
      yield* noteWaiting(saidBefore);
      yield* handover.closed((yield* SubscriptionRef.get(state)).board, bubbleId);
      const applied = TandemBoardLogic.applyDecision(
        yield* SubscriptionRef.get(state),
        {
          id: `pop:${bubbleId}`,
          heard: TandemTranscript.heardOf(yield* Ref.get(transcript), startedAt),
          actions: [{ kind: "pop", bubbleId, why: "The user closed it." }],
        },
        { now: yield* nowIso, rewritten: new Set(), ground: () => undefined, saidBefore },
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
    workingThreads: threadsNow,
    stop: Effect.gen(function* () {
      // First of all, as the check on a step reads it, and a decision can hold the lock for seconds.
      const at = yield* stop.pressed;
      yield* thread.stopped;
      yield* source.stop;
      yield* call.stop;
      // The fallback reads it in its next question. This is for a call service that doesn't know
      // `stopped` on a board frame yet; it takes news about a bubble only.
      if ((yield* call.live) !== undefined) {
        const all = (yield* SubscriptionRef.get(state)).board.bubbles;
        const working = all.find((one) => TandemBoardLogic.isOwned(one) && one.state !== "landed");
        yield* tell(STOPPED, (working ?? all.at(-1))?.id);
      }
      yield* Ref.set(unread, TandemUnread.NOTHING_UNREAD);
      yield* Ref.set(worth, { id: "", rev: 0 });
      yield* Ref.set(leftOut, undefined);
      yield* Ref.set(handed, []);
      yield* refusals.stopped;
      yield* cancelAll;
      yield* call.settled;
      yield* Effect.gen(function* () {
        yield* handover.stopped((yield* SubscriptionRef.get(state)).board);
        // Again for what the decision before this one still sent.
        const unsure = new Set(yield* cancelAll);
        yield* edit((now) => TandemBoardLogic.stopped(now, unsure));
        yield* call.tellStopped;
        yield* Ref.update(shownStop, (before) => Math.max(before, at));
      }).pipe(lock.withPermits(1));
    }),
    board: Effect.map(SubscriptionRef.get(state), ({ board }) => board),
    boards: SubscriptionRef.changes(state).pipe(
      Stream.map(({ board }) => board),
      Stream.changesWith((a, b) => a.revision === b.revision),
    ),
    states: SubscriptionRef.changes(state),
    outputs: Stream.fromPubSub(outputs),
    call,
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

export const layer = Layer.effect(TandemSession, Effect.flatMap(make, TandemObserver.observe)).pipe(
  Layer.provideMerge(Layer.merge(TandemQueue.layer, TandemApprovals.layer)),
  Layer.provide(
    Layer.mergeAll(
      TandemBubbles.layer.pipe(Layer.provide(TandemTaskLedger.layer)),
      TandemFallbackSource.layer,
      TandemCallSource.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(KevBinding.layerLive),
      ),
      TandemSessionLog.layer,
      DecisionEngine.layer.pipe(
        Layer.provide(Kev.layer.pipe(Layer.provide(FetchHttpClient.layer))),
        Layer.provide(KevBinding.layerLive),
      ),
    ),
  ),
);
