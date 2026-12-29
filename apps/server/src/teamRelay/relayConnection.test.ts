import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { openRelayConnection } from "./relayConnection.ts";
import type { RelayWire } from "./TeamRelaySocket.ts";

const makeWire = Effect.gen(function* () {
  const inbox = yield* Queue.unbounded<ReadonlyArray<unknown>>();
  const sent: Array<ReadonlyArray<unknown>> = [];
  const wire: RelayWire = {
    send: (message) =>
      Effect.sync(() => {
        sent.push(message);
        if (message[0] === "AUTH") {
          const event = message[1] as { readonly id: string };
          Queue.offerUnsafe(inbox, ["OK", event.id, true, ""]);
        }
      }),
    receive: Queue.take(inbox),
  };
  yield* Queue.offer(inbox, ["AUTH", "challenge"]);
  return { wire, sent };
});

const closesOf = (sent: ReadonlyArray<ReadonlyArray<unknown>>) =>
  sent.filter((message) => message[0] === "CLOSE").map((message) => message[1]);

describe("relay connection queries", () => {
  it.effect("closes a query the relay never answered, so it stops counting as a subscription", () =>
    Effect.gen(function* () {
      const { wire, sent } = yield* makeWire;
      const connection = yield* openRelayConnection(
        wire,
        "wss://relay.test",
        new Uint8Array(32).fill(7),
      );
      const fiber = yield* connection.query([{ kinds: [1] }]).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("16 seconds");
      yield* Fiber.await(fiber);
      const requested = sent.filter((message) => message[0] === "REQ").map((message) => message[1]);
      expect(requested).toHaveLength(1);
      expect(closesOf(sent)).toEqual(requested);
    }).pipe(Effect.scoped),
  );

  it.effect("closes a query that is cancelled before the relay answers", () =>
    Effect.gen(function* () {
      const { wire, sent } = yield* makeWire;
      const connection = yield* openRelayConnection(
        wire,
        "wss://relay.test",
        new Uint8Array(32).fill(7),
      );
      const fiber = yield* connection.query([{ kinds: [1] }]).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      const requested = sent.filter((message) => message[0] === "REQ").map((message) => message[1]);
      expect(requested).toHaveLength(1);
      expect(closesOf(sent)).toEqual(requested);
    }).pipe(Effect.scoped),
  );
});
