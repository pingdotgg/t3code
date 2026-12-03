import { assert, describe, it } from "@effect/vitest";
import { SCHEMA_BINARY_PONG_FRAME } from "@t3tools/shared/socketFrameParts";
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

  it.effect("defers heartbeats while outbound frames are written and resumes when idle", () =>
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
      const writer = yield* Scope.provide(socket.writer, scope);

      yield* TestClock.adjust("15 seconds");
      yield* writer.write("frame-1");
      yield* TestClock.adjust("15 seconds");
      yield* writer.writeAll(["frame-2", "frame-3"]);
      yield* TestClock.adjust("15 seconds");
      assert.deepStrictEqual(written, ["frame-1", "frame-2", "frame-3"]);

      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(written, ["frame-1", "frame-2", "frame-3", SOCKET_HEARTBEAT_FRAME]);

      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("writes binary Pong heartbeat frames when configured for SchemaBinary sockets", () =>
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
        { frame: SCHEMA_BINARY_PONG_FRAME },
      );
      const scope = yield* Scope.make();
      const writer = yield* Scope.provide(socket.writer, scope);

      const outbound = new Uint8Array([1, 2, 3]);
      yield* TestClock.adjust("15 seconds");
      yield* writer.write(outbound);
      yield* TestClock.adjust("15 seconds");
      assert.deepStrictEqual(written, [outbound]);

      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(written, [outbound, SCHEMA_BINARY_PONG_FRAME]);

      yield* Scope.close(scope, Exit.void);
    }),
  );
});
