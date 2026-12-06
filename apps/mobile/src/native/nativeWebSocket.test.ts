import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

type Listener = (event: Socket.WebSocketEvent) => void;

const { FakeReactNativeWebSocket } = vi.hoisted(() => {
  class FakeReactNativeWebSocket {
    static opened: Array<FakeReactNativeWebSocket> = [];
    readyState = 0;
    readonly #listeners = new Map<string, Set<Listener>>();

    constructor() {
      FakeReactNativeWebSocket.opened.push(this);
    }

    addEventListener(type: string, listener: Listener) {
      const listeners = this.#listeners.get(type) ?? new Set<Listener>();
      listeners.add(listener);
      this.#listeners.set(type, listeners);
    }

    removeEventListener(type: string, listener: Listener) {
      this.#listeners.get(type)?.delete(listener);
    }

    emit(event: Socket.WebSocketEvent & { readonly type: string }) {
      for (const listener of Array.from(this.#listeners.get(event.type) ?? [])) listener(event);
    }

    open() {
      this.readyState = 1;
      this.emit({ type: "open" });
    }

    /** React Native's `websocketFailed` handler: "error", then "close" with the native message. */
    fail(message: string) {
      this.readyState = 3;
      this.emit({ type: "error" });
      this.emit({ type: "close", code: 1006, reason: message });
    }
  }
  vi.stubGlobal("WebSocket", FakeReactNativeWebSocket);
  return { FakeReactNativeWebSocket };
});

import * as NativeWebSocket from "./nativeWebSocket";

const refused = "Expected HTTP 101 response but was '401 Unauthorized'";

// The session reads this status to tell a rejected credential from a network failure.
it.effect("reports the status of a refused upgrade, and none once the socket has opened", () =>
  Effect.gen(function* () {
    const open = yield* Socket.WebSocketConstructor;
    const connect = () => {
      const socket: NativeWebSocket.WebSocketWithUpgradeStatus = open(
        "wss://host.example.test/ws",
        {
          headers: { authorization: "Bearer token" },
        },
      );
      const seen: Array<readonly [string, number | undefined]> = [];
      socket.addEventListener("error", () => seen.push(["error", socket.upgradeStatus]));
      socket.addEventListener("close", () => seen.push(["close", socket.upgradeStatus]));
      return { raw: FakeReactNativeWebSocket.opened.at(-1)!, seen };
    };

    const rejected = connect();
    rejected.raw.fail(refused);
    expect(rejected.seen).toEqual([
      ["error", 401],
      ["close", 401],
    ]);

    const opened = connect();
    opened.raw.open();
    opened.raw.emit({ type: "close", code: 1000, reason: refused });
    expect(opened.seen).toEqual([["close", undefined]]);
  }).pipe(Effect.provide(NativeWebSocket.layer)),
);
