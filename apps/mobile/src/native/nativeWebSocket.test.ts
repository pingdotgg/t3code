import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";
import { beforeEach, vi } from "vite-plus/test";

type Listener = (event: Socket.WebSocketEvent) => void;

interface MockConstructorCall {
  readonly url: string;
  readonly protocols: string | Array<string> | undefined;
  readonly options: { readonly headers: Record<string, string> } | undefined;
}

const { FakeReactNativeWebSocket } = vi.hoisted(() => {
  class FakeReactNativeWebSocket {
    static opened: Array<FakeReactNativeWebSocket> = [];
    static calls: Array<MockConstructorCall> = [];
    readyState = 0;
    readonly #listeners = new Map<string, Set<Listener>>();

    constructor(
      url: string,
      protocols?: string | Array<string>,
      options?: { readonly headers: Record<string, string> },
    ) {
      FakeReactNativeWebSocket.opened.push(this);
      FakeReactNativeWebSocket.calls.push({ url, protocols, options });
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

    open() {
      this.readyState = 1;
      for (const listener of Array.from(this.#listeners.get("open") ?? [])) {
        listener({ type: "open" });
      }
    }

    emitError() {
      for (const listener of Array.from(this.#listeners.get("error") ?? [])) {
        listener({ type: "error" });
      }
    }

    emitClose(code: number, reason: string) {
      this.readyState = 3;
      for (const listener of Array.from(this.#listeners.get("close") ?? [])) {
        listener({ type: "close", code, reason });
      }
    }

    /** React Native's `websocketFailed` handler: "error", then "close" with the native message. */
    fail(message: string) {
      this.readyState = 3;
      for (const listener of Array.from(this.#listeners.get("error") ?? [])) {
        listener({ type: "error" });
      }
      for (const listener of Array.from(this.#listeners.get("close") ?? [])) {
        listener({ type: "close", code: 1006, reason: message });
      }
    }
  }
  vi.stubGlobal("WebSocket", FakeReactNativeWebSocket);
  return { FakeReactNativeWebSocket };
});

import * as NativeWebSocket from "./nativeWebSocket";
import type * as NativeWebSocketIos from "./nativeWebSocket.ios";

type SharedSurface = {
  readonly supportsUpgradeHeaders: boolean;
  readonly hasMatchingEarlySocket: (
    url: string,
    protocols: ReadonlyArray<string>,
    authorization: string,
  ) => boolean;
  readonly setLaunchHint: (hint: string) => void;
  readonly forgetLaunchHint: (environmentId: string) => void;
  readonly earlyConnectionStatus: () => NativeWebSocket.EarlyConnectionStatus | undefined;
  readonly layer: typeof NativeWebSocket.layer;
};

type _AssertDefaultMatchesShared = typeof NativeWebSocket extends SharedSurface ? true : never;
type _AssertIosMatchesShared = typeof NativeWebSocketIos extends SharedSurface ? true : never;
type _AssertUpgradeStatusParity =
  NativeWebSocket.WebSocketWithUpgradeStatus extends NativeWebSocketIos.WebSocketWithUpgradeStatus
    ? NativeWebSocketIos.WebSocketWithUpgradeStatus extends NativeWebSocket.WebSocketWithUpgradeStatus
      ? true
      : never
    : never;
type _AssertEarlyStatusParity =
  NativeWebSocket.EarlyConnectionStatus extends NativeWebSocketIos.EarlyConnectionStatus
    ? NativeWebSocketIos.EarlyConnectionStatus extends NativeWebSocket.EarlyConnectionStatus
      ? true
      : never
    : never;
type _AssertBufferedMessageParity =
  NativeWebSocket.EarlyBufferedMessage extends NativeWebSocketIos.EarlyBufferedMessage
    ? NativeWebSocketIos.EarlyBufferedMessage extends NativeWebSocket.EarlyBufferedMessage
      ? true
      : never
    : never;

const _parityAssertions: readonly [
  _AssertDefaultMatchesShared,
  _AssertIosMatchesShared,
  _AssertUpgradeStatusParity,
  _AssertEarlyStatusParity,
  _AssertBufferedMessageParity,
] = [true, true, true, true, true];

describe("nativeWebSocket", () => {
  beforeEach(() => {
    FakeReactNativeWebSocket.opened = [];
    FakeReactNativeWebSocket.calls = [];
  });

  it.effect("forwards protocols and headers to React Native WebSocket", () =>
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;
      open("wss://host.example.test/ws", {
        protocols: ["t3"],
        headers: { authorization: "Bearer token" },
      });

      expect(FakeReactNativeWebSocket.calls).toEqual([
        {
          url: "wss://host.example.test/ws",
          protocols: ["t3"],
          options: { headers: { authorization: "Bearer token" } },
        },
      ]);
    }).pipe(Effect.provide(NativeWebSocket.layer)),
  );

  it.effect("knows a refused upgrade's status when the error reaches its listeners", () =>
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;
      const socket: NativeWebSocket.WebSocketWithUpgradeStatus = open(
        "wss://host.example.test/ws",
        {
          headers: { authorization: "Bearer token" },
        },
      );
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

  it.effect("does not classify REFUSED_UPGRADE on close after the socket already opened", () =>
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;
      const socket: NativeWebSocket.WebSocketWithUpgradeStatus = open(
        "wss://host.example.test/ws",
        {
          headers: { authorization: "Bearer token" },
        },
      );
      const events: Array<readonly [string, number | undefined]> = [];
      socket.addEventListener("error", () => events.push(["error", socket.upgradeStatus]));
      socket.addEventListener("close", () => events.push(["close", socket.upgradeStatus]));

      const raw = FakeReactNativeWebSocket.opened.at(-1)!;
      raw.open();
      raw.emitClose(1000, "Expected HTTP 101 response but was '401 Unauthorized'");

      expect(socket.upgradeStatus).toBeUndefined();
      expect(events).toEqual([["close", undefined]]);
    }).pipe(Effect.provide(NativeWebSocket.layer)),
  );

  it.effect("delivers post-open errors immediately without setting upgradeStatus", () =>
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;
      const socket: NativeWebSocket.WebSocketWithUpgradeStatus = open(
        "wss://host.example.test/ws",
        {
          headers: { authorization: "Bearer token" },
        },
      );
      const seen: Array<string> = [];
      socket.addEventListener("error", () => seen.push("error"));
      socket.addEventListener("close", () => seen.push("close"));

      const raw = FakeReactNativeWebSocket.opened.at(-1)!;
      raw.open();
      raw.emitError();
      expect(seen).toEqual(["error"]);
      expect(socket.upgradeStatus).toBeUndefined();

      raw.emitClose(1006, "Expected HTTP 101 response but was '503 Service Unavailable'");
      expect(seen).toEqual(["error", "close"]);
      expect(socket.upgradeStatus).toBeUndefined();
    }).pipe(Effect.provide(NativeWebSocket.layer)),
  );

  it.effect("snapshots error listeners and isolates exceptions on deferred error emission", () =>
    Effect.gen(function* () {
      const open = yield* Socket.WebSocketConstructor;
      const socket: NativeWebSocket.WebSocketWithUpgradeStatus = open(
        "wss://host.example.test/ws",
        {
          headers: { authorization: "Bearer token" },
        },
      );
      const calls: Array<string> = [];
      const lateListener = () => {
        calls.push("late");
      };

      socket.addEventListener(
        "error",
        () => {
          calls.push("first-once");
          socket.addEventListener("error", lateListener);
        },
        { once: true },
      );
      socket.addEventListener("error", () => {
        calls.push("throwing");
        throw new Error("listener exploded");
      });
      socket.addEventListener("error", () => {
        calls.push(`after-throw:${socket.upgradeStatus}`);
      });
      socket.addEventListener("close", () => {
        calls.push(`close:${socket.upgradeStatus}`);
      });

      const raw = FakeReactNativeWebSocket.opened.at(-1)!;
      raw.fail("Expected HTTP 101 response but was '403 Forbidden'");

      expect(calls).toEqual(["first-once", "throwing", "after-throw:403", "close:403"]);
    }).pipe(Effect.provide(NativeWebSocket.layer)),
  );

  it("reports early socket helpers as no-ops on non-iOS with full iOS export parity", () => {
    expect(_parityAssertions).toEqual([true, true, true, true, true]);
    expect(
      NativeWebSocket.hasMatchingEarlySocket("wss://host.example.test/ws", [], "Bearer token"),
    ).toBe(false);
    expect(NativeWebSocket.earlyConnectionStatus()).toBeUndefined();
    expect(NativeWebSocket.supportsUpgradeHeaders).toBe(true);

    const socket = NativeWebSocket.openWithHeaders("wss://host.example.test/ws", {
      headers: { authorization: "Bearer token" },
    });
    expect(socket.earlyClaimed).toBeUndefined();
    expect(socket.sentBootstrapFrames).toBeUndefined();
    expect(socket.sentBootstrapFramePayloads).toBeUndefined();
    expect(socket.bufferOverflowed).toBeUndefined();
    expect(socket.bufferedMessages).toBeUndefined();
  });
});
