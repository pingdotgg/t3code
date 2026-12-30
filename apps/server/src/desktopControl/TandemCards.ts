/**
 * Which of the live session's words go beside which thing on screen. The helper draws the cards,
 * keeps them in place and reports what becomes of their targets
 * (docs/internals/26_tandem-turns-redesign.md).
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import {
  type TandemAnchor,
  type TandemBoard,
  type TandemBubble,
  type TandemCard,
  TandemRect,
  type TandemSessionHelperEvent,
} from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { HelperActOutput, HelperStep, TandemOp } from "./DesktopControl.ts";
import { ANSWER_CALLOUT } from "./PillAnswer.ts";
import * as TandemBoardLogic from "./TandemBoard.ts";
import type * as TandemSession from "./TandemSession.ts";

/** What the helper does with cards. */
export interface CardSurface {
  readonly show: (card: TandemCard) => Effect.Effect<void, DesktopControlUnavailableError>;
  readonly clear: (cardId: string) => Effect.Effect<void, DesktopControlUnavailableError>;
  readonly events: Stream.Stream<TandemSessionHelperEvent>;
}

export interface ReaderInput {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly anchor?: TandemAnchor;
}

const CURSOR: TandemAnchor = { kind: "cursor" };
const NOTICE = "notice";
/** The helper has one reader, so its events carry this id. */
const READER = "reader";

const ActedElement = Schema.Struct({
  result: Schema.Struct({
    actedElement: Schema.Struct({
      elementId: Schema.String,
      windowId: Schema.Int,
      rect: TandemRect,
    }),
  }),
});
const ManagedWindow = Schema.Struct({
  result: Schema.Struct({ window: Schema.Struct({ windowId: Schema.Int }) }),
});
const ReadScreen = Schema.Struct({
  result: Schema.Struct({
    windows: Schema.Array(Schema.Struct({ windowId: Schema.Int, frontmost: Schema.Boolean })),
  }),
});
const decodeActedElement = Schema.decodeUnknownOption(ActedElement);
const decodeManagedWindow = Schema.decodeUnknownOption(ManagedWindow);
const decodeReadScreen = Schema.decodeUnknownOption(ReadScreen);

const windowOf = (anchor: TandemAnchor | undefined) =>
  anchor === undefined || anchor.kind === "cursor" ? undefined : anchor.windowId;

const sameAnchor = (a: TandemAnchor, b: TandemAnchor) =>
  a.kind === b.kind &&
  windowOf(a) === windowOf(b) &&
  (a.kind !== "element" || (b.kind === "element" && a.elementId === b.elementId));

const isWorking = (bubble: TandemBubble) =>
  TandemBoardLogic.isOwned(bubble) && bubble.state !== "landed";

const waitingId = (cardId: string) => `waiting:${cardId}`;
const crashedId = (bubbleId: string) => `crashed:${bubbleId}`;
const approvalId = (bubbleId: string) => `approval:${bubbleId}`;
const statusId = (bubbleId: string) => `status:${bubbleId}`;

const TO_DO: Readonly<Record<NonNullable<TandemCard["approval"]>["action"], string>> = {
  send: "send it",
  delete: "delete it",
  buy: "buy it",
  "change-access": "change access",
};

export const make = Effect.fn("TandemCards.make")(function* (input: {
  readonly surface: CardSurface;
  readonly session: Pick<
    TandemSession.TandemSession["Service"],
    "on" | "board" | "boards" | "noted"
  >;
  /** A version of an approval is on screen. */
  readonly shown?: (approvalId: string, version: number) => Effect.Effect<void>;
  /** The user closed the window an approval stood beside, which is a no. */
  readonly declined?: (approvalId: string) => Effect.Effect<void>;
  readonly reader: (input: ReaderInput) => Effect.Effect<void, DesktopControlUnavailableError>;
}) {
  const { surface, session } = input;
  /** The cards that should be on screen. */
  const cards = yield* Ref.make<ReadonlyMap<string, TandemCard>>(new Map());
  /** Cards whose latest words have been on screen. */
  const shown = yield* Ref.make<ReadonlySet<string>>(new Set());
  const unshown = (id: string) =>
    Ref.update(shown, (all) => new Set([...all].filter((one) => one !== id)));
  const reading = yield* Ref.make<ReaderInput | undefined>(undefined);
  /** What each thread last worked on. */
  const targets = yield* Ref.make<ReadonlyMap<ThreadId, TandemAnchor>>(new Map());
  // The helper answers one request at a time and a batch can hold it, so changes wait here and only
  // the newest version of each card is sent.
  const dirty = yield* Ref.make<ReadonlySet<string>>(new Set());
  const wake = yield* Queue.sliding<void>(1);

  const send = Effect.gen(function* () {
    for (;;) {
      const [id] = yield* Ref.get(dirty);
      if (id === undefined) return;
      yield* Ref.update(dirty, (all) => new Set([...all].filter((one) => one !== id)));
      const card = (yield* Ref.get(cards)).get(id);
      yield* (card === undefined ? surface.clear(id) : surface.show(card)).pipe(Effect.ignore);
    }
  });
  yield* Stream.fromQueue(wake).pipe(
    Stream.runForEach(() => send),
    Effect.forkScoped,
  );
  const changed = (id: string) =>
    Ref.update(dirty, (all) => new Set(all).add(id)).pipe(
      Effect.andThen(Queue.offer(wake, undefined)),
      Effect.asVoid,
    );

  const show = Effect.fn("TandemCards.show")(function* (card: TandemCard) {
    yield* unshown(card.id);
    yield* Ref.update(cards, (all) => new Map(all).set(card.id, card));
    yield* changed(card.id);
  });
  const forget = (id: string) =>
    Ref.modify(cards, (all): [boolean, ReadonlyMap<string, TandemCard>] => {
      if (!all.has(id)) return [false, all];
      const left = new Map(all);
      left.delete(id);
      return [true, left];
    });
  const clear = Effect.fn("TandemCards.clear")(function* (id: string) {
    if (yield* forget(id)) yield* changed(id);
  });
  const clearWhere = Effect.fn("TandemCards.clearWhere")(function* (
    matches: (card: TandemCard) => boolean,
  ) {
    for (const card of (yield* Ref.get(cards)).values()) {
      if (matches(card)) yield* clear(card.id);
    }
  });

  const targetOf = (threadId: ThreadId | undefined) =>
    Effect.map(Ref.get(targets), (all) =>
      threadId === undefined ? CURSOR : (all.get(threadId) ?? CURSOR),
    );
  const bubbleOf = (threadId: ThreadId | undefined) =>
    Effect.map(session.board, ({ bubbles }) =>
      threadId === undefined ? undefined : bubbles.find((bubble) => bubble.threadId === threadId),
    );

  /** Each working bubble's status beside its window; a bubble that left takes its cards with it. */
  const onBoard = Effect.fn("TandemCards.onBoard")(function* (board: TandemBoard) {
    if (!(yield* session.on)) return;
    const there = new Map(board.bubbles.map((bubble) => [bubble.id, bubble]));
    yield* clearWhere(({ bubbleId, id }) => {
      if (bubbleId === undefined) return false;
      const bubble = there.get(bubbleId);
      return (
        bubble === undefined ||
        (id === approvalId(bubbleId) && !TandemBoardLogic.asksUser(bubble)) ||
        (!isWorking(bubble) && (id === statusId(bubbleId) || id === crashedId(bubbleId)))
      );
    });
    const all = yield* Ref.get(targets);
    for (const bubble of board.bubbles) {
      const { approval } = bubble;
      if (approval === undefined || approval.approved !== undefined) continue;
      const id = approvalId(bubble.id);
      const anchor = bubble.threadId === null ? CURSOR : (all.get(bubble.threadId) ?? CURSOR);
      const now = (yield* Ref.get(cards)).get(id);
      const same =
        now?.approval?.id === approval.id &&
        now.approval.version === approval.version &&
        sameAnchor(now.anchor, anchor);
      if (same) continue;
      yield* show({ id, kind: "approval", bubbleId: bubble.id, text: "", anchor, approval });
    }
    for (const bubble of board.bubbles) {
      if (!isWorking(bubble) || bubble.threadId === null) continue;
      const windowId = windowOf(all.get(bubble.threadId));
      if (windowId === undefined) continue;
      const id = statusId(bubble.id);
      const now = (yield* Ref.get(cards)).get(id);
      if (now?.text === bubble.status && windowOf(now.anchor) === windowId) continue;
      yield* show({
        id,
        kind: "status",
        bubbleId: bubble.id,
        text: bubble.status,
        anchor: { kind: "window", windowId },
      });
    }
  });
  yield* session.boards.pipe(Stream.runForEach(onBoard), Effect.forkScoped);

  const setTarget = Effect.fn("TandemCards.setTarget")(function* (
    threadId: ThreadId,
    anchor: TandemAnchor,
  ) {
    yield* Ref.update(targets, (all) => new Map(all).set(threadId, anchor));
    const bubble = yield* bubbleOf(threadId);
    if (bubble !== undefined) yield* clear(crashedId(bubble.id));
    yield* onBoard(yield* session.board);
  });

  const notice = (text: string) =>
    text === "" ? clear(NOTICE) : show({ id: NOTICE, kind: "notice", text, anchor: CURSOR });

  const onTarget = Effect.fn("TandemCards.onTarget")(function* (
    event: Extract<TandemSessionHelperEvent, { readonly event: "card-target" }>,
  ) {
    const app = event.app ?? "The app";
    // Words about a window that closed before they appeared, such as "Closed it.", are still news.
    const unread = !(yield* Ref.get(shown)).has(event.cardId);
    if (event.cardId === READER) {
      const open = yield* Ref.get(reading);
      if (event.state === "closed" && !unread) yield* Ref.set(reading, undefined);
      else if ((event.state === "closed" || event.state === "crashed") && open !== undefined) {
        yield* input.reader({ ...open, anchor: CURSOR }).pipe(Effect.ignore);
      }
      return;
    }
    const card = (yield* Ref.get(cards)).get(event.cardId);
    if (card === undefined) return;
    const approval = card.approval;
    if (approval !== undefined) {
      if (event.state === "covered") {
        yield* show({
          id: waitingId(card.id),
          kind: "notice",
          ...(card.bubbleId === undefined ? {} : { bubbleId: card.bubbleId }),
          text: `Still want to ${TO_DO[approval.action]}? It's waiting in ${app}.`,
          anchor: CURSOR,
        });
      } else {
        yield* clear(waitingId(card.id));
      }
    }
    if (event.state !== "closed" && event.state !== "crashed") return;

    const windowId = windowOf(card.anchor);
    yield* Ref.update(
      targets,
      (all) => new Map([...all].filter(([, anchor]) => windowOf(anchor) !== windowId)),
    );
    const bubble = (yield* session.board).bubbles.find(({ id }) => id === card.bubbleId);
    if (event.state === "closed") {
      if (unread && card.kind === "answer") yield* show({ ...card, anchor: CURSOR });
      // The helper took it down already.
      else yield* forget(card.id);
      if (approval !== undefined && input.declined !== undefined)
        yield* input.declined(approval.id);
      if (bubble !== undefined) {
        yield* session.noted(
          `The ${app} window ${bubble.id} (${bubble.goal}) was in closed${approval === undefined ? "" : ", which is a no to the step it asked about"}.`,
          bubble.id,
        );
      }
      return;
    }
    // The question outlives a crash: they may still want it once the app is back.
    if (approval !== undefined) yield* show({ ...card, anchor: CURSOR });
    if (bubble === undefined || !isWorking(bubble)) {
      return yield* show({ ...card, anchor: CURSOR });
    }
    if (approval === undefined) yield* clear(card.id);
    const id = crashedId(bubble.id);
    // Several of a bubble's cards can sit beside the window that crashed.
    if ((yield* Ref.get(cards)).has(id)) return;
    const text = `${app} crashed. Do you want me to reopen it and continue?`;
    yield* show({ id, kind: "notice", bubbleId: bubble.id, text, anchor: CURSOR });
    yield* session.noted(`${bubble.id} (${bubble.goal}): asked the user "${text}"`, bubble.id);
  });
  const onShown = Effect.fn("TandemCards.onShown")(function* (
    event: Extract<TandemSessionHelperEvent, { readonly event: "card-shown" }>,
  ) {
    yield* Ref.update(shown, (all) => new Set(all).add(event.cardId));
    const approval = (yield* Ref.get(cards)).get(event.cardId)?.approval;
    if (approval === undefined || event.approvalVersion === undefined) return;
    if (input.shown !== undefined) yield* input.shown(approval.id, event.approvalVersion);
  });
  yield* surface.events.pipe(
    Stream.runForEach((event) =>
      event.event === "card-target" ? onTarget(event) : onShown(event),
    ),
    Effect.forkScoped,
  );

  return {
    /** For cards this file does not decide about, such as approvals. */
    show,
    clear,
    targetOf,
    notice,
    /** A reply in words, beside what its thread is working on. */
    answer: Effect.fn("TandemCards.answer")(function* (
      text: string,
      threadId: ThreadId | undefined,
    ) {
      const bubble = yield* bubbleOf(threadId);
      yield* clear(NOTICE);
      yield* show({
        id: `answer:${bubble?.id ?? threadId ?? "session"}`,
        kind: "answer",
        ...(bubble === undefined ? {} : { bubbleId: bubble.id }),
        text,
        anchor: yield* targetOf(threadId),
      });
    }),
    reader: Effect.fn("TandemCards.reader")(function* (
      card: Omit<ReaderInput, "anchor">,
      threadId: ThreadId | undefined,
    ) {
      const placed = { ...card, anchor: yield* targetOf(threadId) };
      yield* unshown(READER);
      yield* Ref.set(reading, card.text === "" ? undefined : placed);
      yield* input.reader(placed);
    }),
    /** The user moved on, so what was said about the subject before goes. */
    subjectChanged: clearWhere(({ kind }) => kind === "answer" || kind === "notice"),
    /** Reads what a thread's batch acted on from the helper's results. */
    acted: Effect.fn("TandemCards.acted")(function* (
      threadId: ThreadId,
      steps: ReadonlyArray<HelperStep>,
      results: HelperActOutput["results"],
    ) {
      let anchor: TandemAnchor | undefined;
      steps.forEach((step, index) => {
        const windowId = results[index]?.windowId;
        if (windowId === undefined) return;
        const at = step.kind === "ink" ? step.points[0] : undefined;
        anchor =
          step.kind === "ink" && step.name === ANSWER_CALLOUT && at !== undefined
            ? {
                kind: "window",
                windowId,
                rect: { ...at, width: step.width ?? 0, height: step.height ?? 0 },
              }
            : { kind: "window", windowId };
      });
      if (anchor !== undefined) yield* setTarget(threadId, anchor);
    }),
    /** Reads what a core tool was about from the helper's reply. */
    used: Effect.fn("TandemCards.used")(function* (
      threadId: ThreadId,
      op: TandemOp,
      reply: unknown,
    ) {
      if (op === "act_element") {
        const acted = Option.getOrUndefined(decodeActedElement(reply))?.result.actedElement;
        if (acted !== undefined) yield* setTarget(threadId, { kind: "element", ...acted });
      } else if (op === "manage_window") {
        const windowId = Option.getOrUndefined(decodeManagedWindow(reply))?.result.window.windowId;
        if (windowId !== undefined) yield* setTarget(threadId, { kind: "window", windowId });
      } else if (op === "read_screen") {
        const front = Option.getOrUndefined(decodeReadScreen(reply))?.result.windows.find(
          ({ frontmost }) => frontmost,
        );
        // Looking again at the window keeps the control in it that it last used.
        if (front === undefined || windowOf(yield* targetOf(threadId)) === front.windowId) return;
        yield* setTarget(threadId, { kind: "window", windowId: front.windowId });
      }
    }),
    /** The helper restarted or the session went off: nothing is on screen and element ids are void. */
    reset: Effect.all(
      [
        Ref.set(cards, new Map()),
        Ref.set(dirty, new Set()),
        Ref.set(shown, new Set()),
        Ref.set(targets, new Map()),
        Ref.set(reading, undefined),
      ],
      { discard: true },
    ),
  };
});
