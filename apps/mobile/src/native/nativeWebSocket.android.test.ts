import type { WebSocketWithUpgradeStatus } from "@t3tools/client-runtime/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";

import {
  createAndroidWebSocketConstructor,
  type ReactNativeWebSocketConstructor,
  type ReactNativeWebSocketLike,
} from "./nativeWebSocket.android";

class FakeReactNativeWebSocket implements ReactNativeWebSocketLike {
  static latest: FakeReactNativeWebSocket | undefined;

  readonly protocols: string | ReadonlyArray<string> | null | undefined;
  readonly options: { readonly headers?: Readonly<Record<string, string>> } | undefined;
  readyState = 0;
  readonly #listeners = new Map<string, Array<(event: Socket.WebSocketEvent) => void>>();

  constructor(
    _url: string,
    protocols?: string | ReadonlyArray<string> | null,
    options?: { readonly headers?: Readonly<Record<string, string>> },
  ) {
    this.protocols = protocols;
    this.options = options;
    FakeReactNativeWebSocket.latest = this;
  }

  addEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  removeEventListener(): void {}

  send(): void {}

  close(): void {
    this.readyState = 3;
  }

  /** Mirrors React Native WebSocket.js `websocketFailed`: error then close synchronously. */
  emitFailed(message: string): void {
    this.readyState = 3;
    for (const listener of this.#listeners.get("error") ?? []) listener({ type: "error" });
    const close = { type: "close", code: 1006, reason: message } as Socket.WebSocketEvent;
    for (const listener of this.#listeners.get("close") ?? []) listener(close);
  }
}

describe("NativeWebSocket (Android)", () => {
  it.effect("sends upgrade headers and reports a refused upgrade's status to Effect Socket", () =>
    Effect.gen(function* () {
      const socket = createAndroidWebSocketConstructor(
        FakeReactNativeWebSocket as unknown as ReactNativeWebSocketConstructor,
      )("wss://host.example.test/ws", {
        headers: { authorization: "DPoP tok-1", dpop: "proof-1" },
      }) as WebSocketWithUpgradeStatus;
      const raw = FakeReactNativeWebSocket.latest!;
      // React Native takes headers only in its 3rd argument, after a null protocol list.
      expect(raw.protocols).toBeNull();
      expect(raw.options).toEqual({ headers: { authorization: "DPoP tok-1", dpop: "proof-1" } });

      // The status must be set when the error event reaches a listener, before the close.
      let statusAtError: number | undefined;
      socket.addEventListener("error", () => {
        statusAtError = socket.upgradeStatus;
      });
      const subscribed = yield* Queue.unbounded<void>();
      const attach = socket.addEventListener.bind(socket);
      socket.addEventListener = (type, listener, options) => {
        attach(type, listener, options);
        if (type === "open") Queue.offerUnsafe(subscribed, undefined);
      };
      const effectSocket = yield* Socket.fromWebSocket(Effect.succeed(socket));
      const reader = yield* Effect.forkChild(Effect.flip(Effect.scoped(effectSocket.reader)));
      yield* Queue.take(subscribed);

      raw.emitFailed("Expected HTTP 101 response but was '403 Forbidden'");
      const error = yield* Fiber.join(reader);
      expect(error.reason._tag).toBe("SocketOpenError");
      expect(statusAtError).toBe(403);
    }),
  );
});
