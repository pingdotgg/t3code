import type { WebSocketWithUpgradeStatus } from "@t3tools/client-runtime/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Socket from "effect/socket/Socket";

import { createAndroidWebSocketConstructor } from "./nativeWebSocket.android";

/** Minimal stand-in for React Native's EventTarget-based WebSocket. */
class FakeReactNativeWebSocket extends EventTarget {
  static latest: FakeReactNativeWebSocket;
  readyState = 0;
  readonly args: ReadonlyArray<unknown>;
  readonly listening = Deferred.makeUnsafe<void>();

  constructor(...args: ReadonlyArray<unknown>) {
    super();
    this.args = args;
    FakeReactNativeWebSocket.latest = this;
  }

  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
    super.addEventListener(...args);
    if (args[0] === "open") Deferred.doneUnsafe(this.listening, Effect.void);
  }

  send(): void {}
  close(): void {}

  /** Mirrors React Native WebSocket.js `websocketFailed`: error then close synchronously. */
  fail(message: string): void {
    this.readyState = 3;
    this.dispatchEvent(new Event("error"));
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: message }));
  }
}

describe("NativeWebSocket (Android)", () => {
  it.effect("sends upgrade headers and reports a refused upgrade's status to Effect Socket", () =>
    Effect.gen(function* () {
      const headers = { authorization: "DPoP tok-1" };
      const ws = createAndroidWebSocketConstructor(FakeReactNativeWebSocket)("wss://host.test/ws", {
        headers,
      }) as WebSocketWithUpgradeStatus;
      const raw = FakeReactNativeWebSocket.latest;
      expect(raw.args).toEqual(["wss://host.test/ws", null, { headers }]);

      let statusAtError: number | undefined;
      ws.addEventListener("error", () => {
        statusAtError = ws.upgradeStatus;
      });
      const socket = yield* Socket.fromWebSocket(Effect.succeed(ws));
      const reader = yield* Effect.forkChild(Effect.flip(Effect.scoped(socket.reader)));
      yield* Deferred.await(raw.listening);

      raw.fail("Expected HTTP 101 response but was '403 Forbidden'");
      const error = yield* Fiber.join(reader);
      expect(error.reason._tag).toBe("SocketOpenError");
      expect(statusAtError).toBe(403);
    }),
  );
});
