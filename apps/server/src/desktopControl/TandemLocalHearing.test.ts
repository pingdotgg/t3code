import { expect, it } from "@effect/vitest";
import type { TandemSurfaceEvent, TandemSurfaceOp } from "@t3tools/contracts/tandemSurface";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TandemLocalHearing from "./TandemLocalHearing.ts";

const audio = (stream: number, ms = 100): TandemSurfaceEvent => ({
  event: "local-audio",
  stream,
  pcm: new Uint8Array(ms * 32),
});
const end = (stream: number, finish = true): TandemSurfaceEvent => ({
  event: "local-end",
  stream,
  finish,
});

const slowPiece = () => ({
  begun: Promise.withResolvers<void>(),
  heard: Promise.withResolvers<void>(),
});

/** A model that hears "word" in every piece, and the app's end. */
const setup = Effect.fnUntraced(function* (options: { readonly installed?: boolean } = {}) {
  const events = yield* Queue.unbounded<TandemSurfaceEvent>();
  const told = yield* Queue.unbounded<TandemSurfaceOp>();
  const model = { loads: 0, loaded: false, windows: [] as unknown[], breaks: false };
  /** Set, a piece takes until it is `heard`. */
  const slow: { piece?: ReturnType<typeof slowPiece> } = {};
  let count = 0;
  yield* TandemLocalHearing.hear(
    { request: (op) => Queue.offer(told, op), events: Stream.fromQueue(events) },
    {
      ready: Effect.sync(() => options.installed !== false),
      open: Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => ((model.loads += 1), (model.loaded = true))),
          () => Effect.sync(() => (model.loaded = false)),
        );
        return {
          vadPath: undefined,
          model: {
            backend: "test",
            begin: async (_options, _filter, _vad, windowMs) => {
              count = 0;
              model.windows.push(windowMs);
            },
            feed: async () => {
              if (model.breaks) throw new Error("Speech process exited.");
              slow.piece?.begun.resolve();
              await slow.piece?.heard.promise;
              count += 1;
              return {
                revision: count,
                text: { committed: Array(count).fill("word").join(" "), tentative: "" },
              };
            },
            finish: async () => `${count} words.`,
            reset: async () => {},
          },
        };
      }),
    },
  );
  return {
    model,
    slow,
    say: (...all: ReadonlyArray<TandemSurfaceEvent>) => Queue.offerAll(events, all),
    next: Queue.take(told),
  };
});
const words = (stream: number, text: string, done = false, audioMs = expect.any(Number)) => ({
  op: "local-words",
  stream,
  text,
  audioMs,
  done,
});

it.effect("the model is loaded for the first sound and let go when none comes", () =>
  Effect.gen(function* () {
    const { model, say, next } = yield* setup();
    yield* say({ event: "listening", state: "listening" });
    expect(yield* next).toEqual({ op: "local-hearing", ready: true });
    expect(model.loads).toBe(0);
    yield* say(audio(1));
    expect(yield* next).toEqual(words(1, "word"));
    yield* say(audio(1), end(1));
    expect(yield* next).toEqual(words(1, "word word"));
    expect(yield* next).toEqual(words(1, "2 words.", true));
    // Nobody wants the second one.
    yield* say(audio(2), end(2, false), audio(3, 1_000), end(3));
    // A word comes only once what follows it was heard.
    expect(yield* next).toEqual(words(3, "word", false, 440));
    expect(yield* next).toEqual(words(3, "1 words.", true, 1_000));
    expect(model).toMatchObject({ loads: 1, loaded: true });
    yield* TestClock.adjust("5 minutes");
    expect(model.loaded).toBe(false);
    yield* say(end(4, false));
    yield* TestClock.adjust("1 second");
    expect(model.loads).toBe(1);
    yield* say(audio(5));
    expect(yield* next).toEqual(words(5, "word"));
    expect(model.loads).toBe(2);
  }).pipe(Effect.scoped),
);

it.effect("a model that stops working starts again, and one that never works is not there", () =>
  Effect.gen(function* () {
    const { model, say, next } = yield* setup();
    yield* say(audio(1));
    expect(yield* next).toEqual(words(1, "word"));
    model.breaks = true;
    yield* say(audio(1));
    expect(yield* next).toEqual(words(1, "word", true));
    model.breaks = false;
    yield* say(audio(1), audio(2));
    expect(yield* next).toEqual(words(2, "word"));
    expect(model.loads).toBe(2);
    yield* TestClock.adjust("5 minutes");
    model.breaks = true;
    yield* say(audio(3));
    expect(yield* next).toEqual(words(3, "", true));
    expect(yield* next).toEqual({ op: "local-hearing", ready: false });
  }).pipe(Effect.scoped),
);

it.effect("a PC that can't keep up hears in bigger steps", () =>
  Effect.gen(function* () {
    const { model, slow, say, next } = yield* setup();
    yield* say(audio(1, 4_000), end(1));
    yield* next;
    yield* next;
    const piece = (slow.piece = slowPiece());
    yield* say(audio(2, 4_000), end(2));
    yield* Effect.promise(() => piece.begun.promise);
    yield* TestClock.adjust("3 seconds");
    piece.heard.resolve();
    yield* next;
    yield* next;
    yield* say(audio(3));
    yield* next;
    expect(model.windows).toEqual([560, 560, 1_040]);
  }).pipe(Effect.scoped),
);
