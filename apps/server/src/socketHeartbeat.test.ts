import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import {
  SOCKET_HEARTBEAT_FRAME,
  SOCKET_HEARTBEAT_INTERVAL,
  withSocketHeartbeat,
} from "./socketHeartbeat.ts";

describe("withSocketHeartbeat", () => {
  it.effect("writes a heartbeat each interval until the writer's scope closes", () =>
    Effect.gen(function* () {
      const written: Array<string | Uint8Array | Socket.CloseEvent> = [];
      const socket = withSocketHeartbeat(
        Socket.make({
          reader: Effect.never,
          writer: Effect.succeed({
            write: (chunk) => Effect.sync(() => void written.push(chunk)),
            writeAll: (chunks) => Effect.sync(() => void written.push(...chunks)),
          }),
        }),
      );
      const scope = yield* Scope.make();
      yield* Scope.provide(socket.writer, scope);

      yield* TestClock.adjust(SOCKET_HEARTBEAT_INTERVAL);
      yield* TestClock.adjust(SOCKET_HEARTBEAT_INTERVAL);
      assert.deepStrictEqual(written, [SOCKET_HEARTBEAT_FRAME, SOCKET_HEARTBEAT_FRAME]);

      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust(SOCKET_HEARTBEAT_INTERVAL);
      assert.strictEqual(written.length, 2);
    }),
  );

  it.effect(
    "defers heartbeats while outbound frames are written and resumes cleanly after idle or slow wakeups",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let extraSleepDelayMs = 0;
        const throttledClock: Clock.Clock = {
          ...baseClock,
          sleep: (duration) => {
            const millis = Duration.toMillis(duration);
            if (extraSleepDelayMs > 0 && Number.isFinite(millis)) {
              const extra = extraSleepDelayMs;
              extraSleepDelayMs = 0;
              return baseClock.sleep(Duration.millis(millis + extra));
            }
            return baseClock.sleep(duration);
          },
        };
        const written: Array<string | Uint8Array | Socket.CloseEvent> = [];
        const socket = withSocketHeartbeat(
          Socket.make({
            reader: Effect.never,
            writer: Effect.succeed({
              write: (chunk) => Effect.sync(() => void written.push(chunk)),
              writeAll: (chunks) => Effect.sync(() => void written.push(...chunks)),
            }),
          }),
        );
        const scope = yield* Scope.make();
        const writer = yield* Scope.provide(socket.writer, scope).pipe(
          Effect.provideService(Clock.Clock, throttledClock),
        );

        yield* TestClock.adjust("15 seconds");
        yield* writer.write("frame-1");
        yield* TestClock.adjust("15 seconds");
        yield* writer.writeAll(["frame-2", "frame-3"]);
        yield* TestClock.adjust("15 seconds");
        assert.deepStrictEqual(written, ["frame-1", "frame-2", "frame-3"]);

        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(written, ["frame-1", "frame-2", "frame-3", SOCKET_HEARTBEAT_FRAME]);

        // Write at +10s, then delay the next idle sleep by +30s: should emit a single heartbeat on wake, not a burst.
        yield* TestClock.adjust("10 seconds");
        yield* writer.write("frame-4");
        extraSleepDelayMs = 30_000;
        yield* TestClock.adjust("20 seconds");
        assert.deepStrictEqual(written, [
          "frame-1",
          "frame-2",
          "frame-3",
          SOCKET_HEARTBEAT_FRAME,
          "frame-4",
        ]);

        yield* TestClock.adjust("30 seconds");
        assert.deepStrictEqual(written, [
          "frame-1",
          "frame-2",
          "frame-3",
          SOCKET_HEARTBEAT_FRAME,
          "frame-4",
          SOCKET_HEARTBEAT_FRAME,
        ]);

        yield* TestClock.adjust("19 seconds");
        assert.strictEqual(written.length, 6);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(written.length, 7);

        yield* Scope.close(scope, Exit.void);
      }),
  );
});
