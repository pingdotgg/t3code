import { describe, expect, it } from "@effect/vitest";
import type { WebSocketWithUpgradeStatus } from "@t3tools/client-runtime/rpc";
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

    send() {}

    close() {}

    /** React Native's `websocketFailed` handler: "error", then "close" with the native message. */
    fail(message: string) {
      this.readyState = 3;
      for (const listener of this.#listeners.get("error") ?? []) listener({ type: "error" });
      for (const listener of this.#listeners.get("close") ?? []) {
        listener({ type: "close", code: 1006, reason: message });
      }
    }
  }
  vi.stubGlobal("WebSocket", FakeReactNativeWebSocket);
  return { FakeReactNativeWebSocket };
});

import * as NativeWebSocket from "./nativeWebSocket";

describe("nativeWebSocket", () => {
  it.effect("knows a refused upgrade's status when the error reaches its listeners", () =>
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;
      const socket: WebSocketWithUpgradeStatus = open("wss://host.example.test/ws", {
        headers: { authorization: "Bearer token" },
      });
      const seen: Array<readonly [string, number | undefined]> = [];
      socket.addEventListener("error", () => seen.push(["error", socket.upgradeStatus]));
      socket.addEventListener("close", () => seen.push(["close", socket.upgradeStatus]));

      FakeReactNativeWebSocket.opened
        .at(-1)
        ?.fail("Expected HTTP 101 response but was '401 Unauthorized'");

      expect(seen).toEqual([
        ["error", 401],
        ["close", 401],
      ]);
    }).pipe(Effect.provide(NativeWebSocket.layer)),
  );
});
