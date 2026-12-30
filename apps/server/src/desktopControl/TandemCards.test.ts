import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TandemBoard,
  TandemBubble,
  TandemCard,
  TandemSessionHelperEvent,
} from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as TandemCards from "./TandemCards.ts";

const THREAD = ThreadId.make("thread:bubble");
const SEND = { x: 700, y: 500, width: 60, height: 24 };

const bubble = (change: Partial<TandemBubble> = {}): TandemBubble => ({
  id: "b1",
  goal: "Message Sam",
  status: "Writing",
  state: "preparing",
  threadId: THREAD,
  findings: [],
  startedAt: "2026-12-29T12:00:00Z",
  ...change,
});
const boardOf = (revision: number, bubbles: ReadonlyArray<TandemBubble>): TandemBoard => ({
  revision,
  path: "fallback",
  listening: "listening",
  bubbles,
  queue: [],
  driving: null,
});

const APPROVAL = {
  id: "a1",
  bubbleId: "b1",
  version: 1,
  action: "send",
  what: "Running late",
  to: "Sam",
} as const;

const ready = { state: "landed", status: "Done" } as const;

type Op = TandemCard | { readonly cleared: string };

/** One working bubble, and what reaches the helper. */
const makeCards = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<Op>();
  const events = yield* Queue.unbounded<TandemSessionHelperEvent>();
  const board = yield* SubscriptionRef.make(boardOf(1, [bubble()]));
  const news: Array<string> = [];
  const seen: Array<string> = [];
  const declined = yield* Queue.unbounded<string>();
  const cards = yield* TandemCards.make({
    surface: {
      show: (card) => Queue.offer(sent, card).pipe(Effect.asVoid),
      clear: (cleared) => Queue.offer(sent, { cleared }).pipe(Effect.asVoid),
      events: Stream.fromQueue(events),
    },
    session: {
      on: Effect.succeed(true),
      board: SubscriptionRef.get(board),
      boards: SubscriptionRef.changes(board),
      noted: (line) => Effect.sync(() => void news.push(line)),
    },
    shown: (id, version) => Effect.sync(() => void seen.push(`${id} v${version}`)),
    declined: (id) => Queue.offer(declined, id).pipe(Effect.asVoid),
    reader: () => Effect.void,
  });
  const target = (cardId: string, state: "covered" | "visible" | "closed" | "crashed") =>
    Queue.offer(events, { event: "card-target", cardId, state, app: "Slack", at: 1 });
  const shown = (cardId: string, version?: number) =>
    Queue.offer(events, {
      event: "card-shown",
      cardId,
      at: 1,
      ...(version === undefined ? {} : { approvalVersion: version }),
    });
  return { cards, sent, board, news, seen, declined, target, shown, next: Queue.take(sent) };
});

const pressedSend = {
  result: { ok: true, actedElement: { elementId: "e-3", windowId: 40, rect: SEND } },
};

it.effect("puts a bubble's status by its window and its answer by the control it used", () =>
  Effect.gen(function* () {
    const { cards, board, next } = yield* makeCards;
    yield* cards.used(THREAD, "act_element", pressedSend);
    const window = { kind: "window" as const, windowId: 40 };
    assert.deepStrictEqual(yield* next, {
      id: "status:b1",
      kind: "status",
      bubbleId: "b1",
      text: "Writing",
      anchor: window,
    });
    // Reading the same window again doesn't lose the control.
    yield* cards.used(THREAD, "read_screen", {
      result: { windows: [{ windowId: 40, frontmost: true }] },
    });
    yield* cards.answer("The draft is ready.", THREAD);
    assert.deepStrictEqual(yield* next, {
      id: "answer:b1",
      kind: "answer",
      bubbleId: "b1",
      text: "The draft is ready.",
      anchor: { kind: "element", elementId: "e-3", windowId: 40, rect: SEND },
    });
    yield* SubscriptionRef.set(board, boardOf(2, [bubble({ state: "landed", status: "Done" })]));
    assert.deepStrictEqual(yield* next, { cleared: "status:b1" });
    yield* SubscriptionRef.set(board, boardOf(3, []));
    assert.deepStrictEqual(yield* next, { cleared: "answer:b1" });
  }).pipe(Effect.scoped),
);

it.effect("keeps words about nothing on screen by the cursor until the subject changes", () =>
  Effect.gen(function* () {
    const { cards, next } = yield* makeCards;
    yield* cards.answer("It's 4 pm in Berlin.", undefined);
    const shown = yield* next;
    assert.deepStrictEqual("anchor" in shown && shown.anchor, { kind: "cursor" });
    yield* cards.subjectChanged;
    assert.deepStrictEqual(yield* next, { cleared: "answer:session" });
  }).pipe(Effect.scoped),
);

it.effect("moves a reply to the cursor when its window closed before the user could read it", () =>
  Effect.gen(function* () {
    const { cards, target, shown, next } = yield* makeCards;
    const reply = (text: string) => cards.answer(text, THREAD).pipe(Effect.andThen(next));
    yield* cards.used(THREAD, "act_element", pressedSend);
    yield* next;
    yield* reply("Closed it.");
    yield* target("answer:b1", "closed");
    assert.deepStrictEqual(yield* next, {
      id: "answer:b1",
      kind: "answer",
      bubbleId: "b1",
      text: "Closed it.",
      anchor: { kind: "cursor" },
    });

    yield* cards.used(THREAD, "act_element", pressedSend);
    yield* reply("The draft is ready.");
    yield* shown("answer:b1");
    yield* target("answer:b1", "closed");
    // Read already, so it went with its window: only the next card's news reaches the helper.
    yield* cards.answer("It's 4 pm in Berlin.", undefined);
    yield* next;
    yield* target("answer:session", "crashed");
    const after = yield* next;
    assert.strictEqual("id" in after && after.id, "answer:session");
  }).pipe(Effect.scoped),
);

it.effect("offers to reopen an app that crashed under a bubble's work, once", () =>
  Effect.gen(function* () {
    const { cards, target, news, next } = yield* makeCards;
    yield* cards.used(THREAD, "act_element", pressedSend);
    yield* next;
    yield* cards.answer("The draft is ready.", THREAD);
    yield* next;
    yield* target("status:b1", "crashed");
    yield* target("answer:b1", "crashed");
    const ops = [yield* next, yield* next, yield* next];
    assert.sameDeepMembers(ops, [
      { cleared: "status:b1" },
      { cleared: "answer:b1" },
      {
        id: "crashed:b1",
        kind: "notice",
        bubbleId: "b1",
        text: "Slack crashed. Do you want me to reopen it and continue?",
        anchor: { kind: "cursor" },
      },
    ]);
    assert.lengthOf(news, 1);
  }).pipe(Effect.scoped),
);

it.effect("says where a covered approval waits, until it can be seen again", () =>
  Effect.gen(function* () {
    const { board, target, next } = yield* makeCards;
    yield* SubscriptionRef.set(board, boardOf(2, [bubble({ approval: APPROVAL })]));
    yield* next;
    yield* target("approval:b1", "covered");
    const waiting = yield* next;
    assert.strictEqual(
      "text" in waiting && waiting.text,
      "Still want to send it? It's waiting in Slack.",
    );
    yield* target("approval:b1", "visible");
    assert.deepStrictEqual(yield* next, { cleared: "waiting:approval:b1" });
  }).pipe(Effect.scoped),
);

it.effect("asks beside what the bubble works on, until the user said yes", () =>
  Effect.gen(function* () {
    const { cards, board, target, shown, seen, next } = yield* makeCards;
    const approval = APPROVAL;
    const card = { id: "approval:b1", kind: "approval", bubbleId: "b1", text: "" } as const;
    yield* SubscriptionRef.set(board, boardOf(2, [bubble({ ...ready, approval })]));
    assert.deepStrictEqual(yield* next, { ...card, approval, anchor: { kind: "cursor" } });
    yield* cards.used(THREAD, "act_element", pressedSend);
    const beside = { kind: "element", elementId: "e-3", windowId: 40, rect: SEND } as const;
    assert.deepStrictEqual(yield* next, { ...card, approval, anchor: beside });
    yield* shown("approval:b1", 1);
    yield* target("approval:b1", "crashed");
    assert.deepStrictEqual(yield* next, { ...card, approval, anchor: { kind: "cursor" } });
    assert.deepStrictEqual(seen, ["a1 v1"]);
    const approved = { ...approval, approved: { version: 1, via: "spoken-yes" as const } };
    yield* SubscriptionRef.set(board, boardOf(3, [bubble({ ...ready, approval: approved })]));
    assert.deepStrictEqual(yield* next, { cleared: "approval:b1" });
  }).pipe(Effect.scoped),
);

it.effect("takes closing the window an approval stands beside as a no", () =>
  Effect.gen(function* () {
    const { cards, board, declined, target, next } = yield* makeCards;
    yield* SubscriptionRef.set(board, boardOf(2, [bubble({ ...ready, approval: APPROVAL })]));
    yield* next;
    yield* cards.used(THREAD, "act_element", pressedSend);
    yield* next;
    yield* target("approval:b1", "closed");
    assert.strictEqual(yield* Queue.take(declined), "a1");
    // The next card is a later one, so the approval was not put back.
    yield* SubscriptionRef.set(
      board,
      boardOf(3, [bubble({ ...ready, approval: { ...APPROVAL, id: "a2" } })]),
    );
    const card = yield* next;
    assert.isTrue("approval" in card && card.approval?.id === "a2");
  }).pipe(Effect.scoped),
);
