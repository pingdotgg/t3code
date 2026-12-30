import { expect, it } from "@effect/vitest";
import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type { TandemReplyOver } from "@t3tools/contracts/tandemSession";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as TandemReplyTurns from "./TandemReplyTurns.ts";

/** Lets everything that can run do so. */
const settled = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));

/** A voice that takes until `synthesized` to make its first sound, and a player with these ends. */
const setup = Effect.fnUntraced(function* (options: {
  readonly synthesized?: Effect.Effect<boolean>;
  readonly end?: Effect.Effect<void, DesktopControlUnavailableError>;
  readonly wanted?: Effect.Effect<boolean>;
}) {
  const said = yield* Queue.unbounded<string>();
  const ends = yield* Queue.unbounded<string>();
  const over = yield* Queue.unbounded<TandemReplyOver>();
  const gone = yield* Queue.unbounded<void>();
  const cards: Array<string> = [];
  const turns = yield* TandemReplyTurns.make({
    voice: {
      say: (text) =>
        Queue.offer(said, text).pipe(
          Effect.andThen(options.synthesized ?? Effect.succeed(true)),
          Effect.map((spoken) => ({ spoken })),
        ),
      idle: Effect.void,
      stop: Effect.void,
    },
    player: {
      end: (turn, cut) =>
        Queue.offer(ends, `${turn}${cut ? " cut" : ""}`).pipe(
          Effect.andThen(options.end ?? Effect.void),
        ),
      over: Stream.fromQueue(over),
      gone: Stream.fromQueue(gone),
    },
    wanted: () => options.wanted ?? Effect.succeed(true),
    card: (text) => Effect.sync(() => void cards.push(text)),
  });
  const say = (text: string) =>
    turns.say({ text, isBubble: false, aloud: false, onCard: true, told: () => Effect.void });
  return { turns, say, said, ends, over, gone, cards };
});

it.effect("a player that is gone, or can't be told, doesn't hold up the next reply", () =>
  Effect.gen(function* () {
    const lost = yield* setup({});
    yield* lost.say("One.");
    yield* lost.say("Two.");
    expect([yield* Queue.take(lost.said), yield* Queue.take(lost.ends)]).toEqual(["One.", "1"]);
    yield* Queue.offer(lost.gone, undefined);
    expect(yield* Queue.take(lost.said)).toBe("Two.");

    const deaf = yield* setup({
      end: Effect.fail(new DesktopControlUnavailableError({ reason: "No helper." })),
    });
    yield* deaf.say("One.");
    yield* deaf.say("Two.");
    expect(yield* Queue.takeN(deaf.said, 2)).toEqual(["One.", "Two."]);
  }),
);

it.effect("Stop before a reply's first sound: it isn't written, and is cut if it still plays", () =>
  Effect.gen(function* () {
    for (const plays of [false, true]) {
      const first = yield* Deferred.make<boolean>();
      const { turns, say, said, ends, cards } = yield* setup({
        synthesized: Deferred.await(first),
      });
      const reply = yield* say("One.");
      const outcome = yield* Effect.forkChild(reply.outcome);
      yield* Queue.take(said);
      yield* turns.stop;
      expect(yield* Queue.take(ends)).toBe("1 cut");
      yield* Deferred.succeed(first, plays);
      yield* Fiber.join(outcome);
      if (plays) expect(yield* Queue.take(ends)).toBe("1 cut");
      expect(cards).toEqual([]);
    }
  }),
);

it.effect("a reply that can't be said goes on a card, and the next is still said", () =>
  Effect.gen(function* () {
    const { say, said, cards } = yield* setup({ synthesized: Effect.succeed(false) });
    const one = yield* say("One.");
    yield* say("Two.");
    expect(yield* one.outcome).toEqual({ spoken: false });
    expect(yield* Queue.takeN(said, 2)).toEqual(["One.", "Two."]);
    expect(cards[0]).toBe("One.");
  }),
);

it.effect("talking while the next reply is on its way puts it and those that wait on a card", () =>
  Effect.gen(function* () {
    for (const plays of [false, true]) {
      const made = yield* Queue.unbounded<boolean>();
      const { say, said, ends, over, cards } = yield* setup({ synthesized: Queue.take(made) });
      yield* say("One.");
      yield* say("Two.");
      yield* say("Three.");
      yield* Queue.offer(made, true);
      expect(yield* Queue.take(ends)).toBe("1");
      yield* Queue.offer(over, { event: "reply-over", turn: 1 });
      expect(yield* Queue.takeN(said, 2)).toEqual(["One.", "Two."]);
      yield* Queue.offer(over, { event: "reply-over", cut: "user" });
      yield* settled;
      yield* Queue.offer(made, plays);
      if (plays) {
        expect(yield* Queue.take(ends)).toBe("2 cut");
        yield* Queue.offer(over, { event: "reply-over", turn: 2, cut: "stop" });
      }
      yield* settled;
      yield* say("Four.");
      expect(yield* Queue.take(said)).toBe("Four.");
      expect(cards).toEqual(["Two.\n\nThree."]);
    }
  }),
);

it.effect("a reply that is still being made outlives the player", () =>
  Effect.gen(function* () {
    const made = yield* Queue.unbounded<boolean>();
    const { say, said, ends, over, gone } = yield* setup({ synthesized: Queue.take(made) });
    yield* say("One.");
    yield* say("Two.");
    expect(yield* Queue.take(said)).toBe("One.");
    yield* Queue.offer(gone, undefined);
    yield* settled;
    yield* Queue.offer(made, true);
    expect(yield* Queue.take(ends)).toBe("1");
    yield* settled;
    expect(yield* Queue.size(said)).toBe(0);
    yield* Queue.offer(over, { event: "reply-over", turn: 1 });
    expect(yield* Queue.take(said)).toBe("Two.");
  }),
);

it.effect("Stop before a reply reaches the voice: it never starts", () =>
  Effect.gen(function* () {
    const wanted = yield* Deferred.make<boolean>();
    const { turns, say, said } = yield* setup({ wanted: Deferred.await(wanted) });
    const reply = yield* say("One.");
    yield* settled;
    yield* turns.stop;
    yield* Deferred.succeed(wanted, true);
    expect(yield* reply.outcome).toEqual({ spoken: false });
    expect(yield* Queue.size(said)).toBe(0);
  }),
);
