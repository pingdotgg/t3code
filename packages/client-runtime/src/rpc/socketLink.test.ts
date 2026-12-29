import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Socket from "effect/socket/Socket";

import { makeSocketLink } from "./socketLink.ts";

const open = Effect.gen(function* () {
  const inbound = yield* Queue.unbounded<string>();
  const written: Array<unknown> = [];
  let timedOut = false;
  const link = yield* makeSocketLink({
    pingInterval: undefined,
    onTimeout: Effect.sync(() => {
      timedOut = true;
    }),
  });
  const reader = yield* link.watch(
    Socket.make({
      reader: Effect.succeed({
        pull: Effect.map(Queue.take(inbound), (frame) => [frame] as const),
        upgrade: Effect.die("unused"),
      } as unknown as Socket.Reader),
      writer: Effect.succeed({
        write: (chunk) => Effect.sync(() => void written.push(chunk)),
        writeAll: (chunks) => Effect.sync(() => void written.push(...chunks)),
      }),
    }),
  ).reader;
  const reading = yield* Effect.forkScoped(Effect.forever(reader.pull));
  yield* TestClock.adjust(0);
  const answer = Effect.andThen(Queue.offer(inbound, "{}"), TestClock.adjust(0));
  const roundTrip = (ms: number) =>
    Effect.gen(function* () {
      link.requestSent("sample");
      yield* TestClock.adjust(ms);
      yield* answer;
      link.responseReceived("sample");
    });
  return { link, written, answer, reading, roundTrip, timedOut: () => timedOut };
});

describe("makeSocketLink", () => {
  it.effect("pings a fast link only after it was silent for the interval", () =>
    Effect.gen(function* () {
      const socket = yield* open;
      yield* socket.roundTrip(50);
      for (let index = 0; index < 5; index++) {
        yield* TestClock.adjust("4 seconds");
        yield* socket.answer;
      }
      assert.strictEqual(socket.written.length, 0);
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(socket.written, ['{"_tag":"Ping"}']);
      assert.isFalse(socket.link.isConstrained());
    }),
  );

  it.effect("leaves a slow link to the server's heartbeat, but checks an unanswered request", () =>
    Effect.gen(function* () {
      const socket = yield* open;
      yield* socket.roundTrip(400);
      assert.isTrue(socket.link.isConstrained());
      yield* TestClock.adjust("20 seconds");
      yield* socket.answer;
      yield* TestClock.adjust("20 seconds");
      yield* socket.answer;
      assert.strictEqual(socket.written.length, 0);

      yield* TestClock.adjust("1 second");
      socket.link.requestSent("message");
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(socket.written.length, 1);
    }),
  );

  it.effect("fails the read when a ping gets no frame back", () =>
    Effect.gen(function* () {
      const socket = yield* open;
      yield* TestClock.adjust("19 seconds");
      assert.isFalse(socket.timedOut());
      yield* TestClock.adjust("1 second");
      assert.isTrue(socket.timedOut());
      const error = yield* Effect.flip(Fiber.join(socket.reading));
      assert.strictEqual(error.reason._tag, "SocketReadError");
    }),
  );
});
