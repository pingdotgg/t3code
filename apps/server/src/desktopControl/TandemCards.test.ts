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

type Op = TandemCard | { readonly cleared: string };

/** One working bubble, and what reaches the helper. */
const makeCards = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<Op>();
  const events = yield* Queue.unbounded<TandemSessionHelperEvent>();
  const board = yield* SubscriptionRef.make(boardOf(1, [bubble()]));
  const news: Array<string> = [];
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
    reader: () => Effect.void,
  });
  const target = (cardId: string, state: "covered" | "visible" | "closed" | "crashed") =>
    Queue.offer(events, { event: "card-target", cardId, state, app: "Slack", at: 1 });
  const shown = (cardId: string) => Queue.offer(events, { event: "card-shown", cardId, at: 1 });
  return { cards, sent, board, news, target, shown, next: Queue.take(sent) };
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
    const { cards, target, next } = yield* makeCards;
    yield* cards.show({
      id: "approval:b1",
      kind: "approval",
      bubbleId: "b1",
      text: "",
      anchor: { kind: "window", windowId: 40 },
      approval: {
        id: "a1",
        bubbleId: "b1",
        version: 1,
        action: "send",
        what: "Running late",
        to: "Sam",
      },
    });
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
