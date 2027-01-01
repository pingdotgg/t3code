import { assert, describe, it } from "@effect/vitest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { TerminalAttachStreamEvent } from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { withOutputWindow } from "./OutputProtocol.ts";

describe("withOutputWindow outbound priority lane", () => {
  it.effect("prioritizes interactive RPC replies ahead of queued bulk terminal chunks", () =>
    Effect.gen(function* () {
      const sentOrder: Array<string> = [];
      const firstSendStarted = yield* Deferred.make<void>();
      const releaseFirstSend = yield* Deferred.make<void>();
      let blockedFirst = false;

      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const baseProtocol = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (_clientId, response) =>
              Effect.gen(function* () {
                const label =
                  response._tag === "Chunk"
                    ? "chunk:" + String(response.requestId)
                    : response._tag === "Exit"
                      ? "exit:" + String(response.requestId)
                      : response._tag;
                if (!blockedFirst) {
                  blockedFirst = true;
                  yield* Deferred.succeed(firstSendStarted, undefined);
                  yield* Deferred.await(releaseFirstSend);
                }
                sentOrder.push(label);
              }),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );

      const protocol = withOutputWindow(baseProtocol, { ackWindow: 4 });
      yield* Effect.forkScoped(protocol.run(() => Effect.void));
      const write = yield* Deferred.await(receive);

      // Register a byte-windowed terminal stream on request 1.
      yield* write(0, {
        _tag: "Request",
        id: "1",
        tag: WS_METHODS.terminalAttach,
        payload: null,
        headers: [],
      });

      const makeTermChunk = (data: string): RpcMessage.ResponseChunkEncoded => ({
        _tag: "Chunk",
        requestId: "1",
        values: [
          {
            threadId: "thread-1",
            terminalId: "default",
            type: "output",
            data,
          } satisfies TerminalAttachStreamEvent,
        ],
      });

      // Start a slow terminal chunk write that occupies the socket lane.
      const f1 = yield* Effect.forkChild(protocol.send(0, makeTermChunk("chunk-1")));
      yield* Deferred.await(firstSendStarted);

      // Queue another bulk terminal chunk (low priority), then two interactive responses (high priority).
      const f2 = yield* Effect.forkChild(protocol.send(0, makeTermChunk("chunk-2")));
      const f3 = yield* Effect.forkChild(
        protocol.send(0, {
          _tag: "Exit",
          requestId: "99",
          exit: { _tag: "Success", value: { ok: true } },
        }),
      );
      const f4 = yield* Effect.forkChild(protocol.send(0, { _tag: "Pong" }));

      // Yield so f2, f3, f4 all enqueue behind f1.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // Release the blocked first write and join all sends.
      yield* Deferred.succeed(releaseFirstSend, undefined);
      yield* Fiber.join(f1);
      yield* Fiber.join(f2);
      yield* Fiber.join(f3);
      yield* Fiber.join(f4);

      assert.deepStrictEqual(sentOrder, ["chunk:1", "exit:99", "Pong", "chunk:1"]);
    }).pipe(Effect.provide(RpcSerialization.layerJson), Effect.scoped),
  );

  it.effect("skips interrupted queued waiters cleanly without wedging the lane", () =>
    Effect.gen(function* () {
      const sentOrder: Array<string> = [];
      const firstSendStarted = yield* Deferred.make<void>();
      const releaseFirstSend = yield* Deferred.make<void>();
      let blockedFirst = false;

      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const baseProtocol = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (_clientId, response) =>
              Effect.gen(function* () {
                if (!blockedFirst) {
                  blockedFirst = true;
                  yield* Deferred.succeed(firstSendStarted, undefined);
                  yield* Deferred.await(releaseFirstSend);
                }
                sentOrder.push(
                  response._tag === "Exit" ? "exit:" + String(response.requestId) : response._tag,
                );
              }),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );

      const protocol = withOutputWindow(baseProtocol, { ackWindow: 1 });
      yield* Effect.forkScoped(protocol.run(() => Effect.void));
      yield* Deferred.await(receive);

      const f1 = yield* Effect.forkChild(
        protocol.send(0, { _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: 1 } }),
      );
      yield* Deferred.await(firstSendStarted);

      const cancelled = yield* Effect.forkChild(
        protocol.send(0, { _tag: "Exit", requestId: "2", exit: { _tag: "Success", value: 2 } }),
      );
      const after = yield* Effect.forkChild(
        protocol.send(0, { _tag: "Exit", requestId: "3", exit: { _tag: "Success", value: 3 } }),
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(cancelled);

      yield* Deferred.succeed(releaseFirstSend, undefined);
      yield* Fiber.join(f1);
      yield* Fiber.join(after);

      assert.deepStrictEqual(sentOrder, ["exit:1", "exit:3"]);
    }).pipe(Effect.provide(RpcSerialization.layerJson), Effect.scoped),
  );
});
