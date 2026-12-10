import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";

import {
  AndroidConnection,
  createAndroidWebSocketConstructor,
  parseAndroidUpgradeStatus,
  type ReactNativeWebSocketConstructor,
  type ReactNativeWebSocketLike,
} from "./nativeWebSocket.android";

class FakeReactNativeWebSocket implements ReactNativeWebSocketLike {
  static instances: Array<FakeReactNativeWebSocket> = [];

  readonly url: string;
  readonly protocols: string | ReadonlyArray<string> | null | undefined;
  readonly options: { readonly headers?: Readonly<Record<string, string>> } | undefined;
  readyState = 0;
  binaryType = "blob";
  readonly sent: Array<string | Uint8Array<ArrayBuffer>> = [];
  readonly #listeners = new Map<string, Array<(event: Socket.WebSocketEvent) => void>>();

  constructor(
    url: string,
    protocols?: string | ReadonlyArray<string> | null,
    options?: { readonly headers?: Readonly<Record<string, string>> },
  ) {
    this.url = url;
    this.protocols = protocols;
    this.options = options;
    FakeReactNativeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void): void {
    const entries = this.#listeners.get(type) ?? [];
    entries.push(listener);
    this.#listeners.set(type, entries);
  }

  removeEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined) return;
    this.#listeners.set(
      type,
      entries.filter((entry) => entry !== listener),
    );
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.#dispatch("open", { type: "open" });
  }

  /** Mirrors React Native WebSocket.js `websocketFailed`: error then close synchronously. */
  emitFailed(message: string): void {
    this.readyState = 3;
    this.#dispatch("error", { type: "error" });
    this.#dispatch("close", {
      type: "close",
      code: 1006,
      reason: message,
    } as Socket.WebSocketEvent);
  }

  #dispatch(type: string, event: Socket.WebSocketEvent): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined) return;
    for (const listener of entries.slice()) {
      listener(event);
    }
  }
}

describe("NativeWebSocket (Android)", () => {
  it("parses OkHttp non-101 upgrade rejection status codes", () => {
    expect(parseAndroidUpgradeStatus("Expected HTTP 101 response but was '401 Unauthorized'")).toBe(
      401,
    );
    expect(parseAndroidUpgradeStatus("Expected HTTP 101 response but was '403 '")).toBe(403);
    expect(
      parseAndroidUpgradeStatus("Expected HTTP 101 response but was '426 Upgrade Required'"),
    ).toBe(426);
    expect(parseAndroidUpgradeStatus("Failed to connect to /127.0.0.1:3773")).toBeUndefined();
    expect(parseAndroidUpgradeStatus(undefined)).toBeUndefined();
  });

  it("passes upgrade headers in React Native's 3rd constructor argument without dropping them", () => {
    FakeReactNativeWebSocket.instances = [];
    const makeSocket = createAndroidWebSocketConstructor(
      FakeReactNativeWebSocket as unknown as ReactNativeWebSocketConstructor,
    );

    makeSocket("wss://host.example.test/ws", {
      headers: { authorization: "DPoP tok-1", dpop: "proof-1" },
    });
    makeSocket("wss://host.example.test/ws", {
      protocols: ["t3"],
      headers: { authorization: "Bearer tok-2" },
    });

    expect(FakeReactNativeWebSocket.instances).toHaveLength(2);
    expect(FakeReactNativeWebSocket.instances[0]!.protocols).toBeNull();
    expect(FakeReactNativeWebSocket.instances[0]!.options).toEqual({
      headers: { authorization: "DPoP tok-1", dpop: "proof-1" },
    });
    expect(FakeReactNativeWebSocket.instances[1]!.protocols).toEqual(["t3"]);
    expect(FakeReactNativeWebSocket.instances[1]!.options).toEqual({
      headers: { authorization: "Bearer tok-2" },
    });
  });

  it("populates upgradeStatus before dispatching pre-open error and ignores post-open closes", () => {
    FakeReactNativeWebSocket.instances = [];
    const socket = new AndroidConnection(
      FakeReactNativeWebSocket as unknown as ReactNativeWebSocketConstructor,
      "wss://host.example.test/ws",
      undefined,
      { authorization: "DPoP tok-1", dpop: "proof-1" },
    );
    const raw = FakeReactNativeWebSocket.instances[0]!;
    let statusAtError: number | undefined;
    const seen: Array<string> = [];
    socket.addEventListener("error", () => {
      statusAtError = socket.upgradeStatus;
      seen.push("error");
    });
    socket.addEventListener("close", () => {
      seen.push("close");
    });

    raw.emitFailed("Expected HTTP 101 response but was '401 Unauthorized'");
    expect(statusAtError).toBe(401);
    expect(socket.upgradeStatus).toBe(401);
    expect(seen).toEqual(["error", "close"]);

    const opened = new AndroidConnection(
      FakeReactNativeWebSocket as unknown as ReactNativeWebSocketConstructor,
      "wss://host.example.test/ws",
      undefined,
      { authorization: "DPoP tok-1", dpop: "proof-1" },
    );
    const openedRaw = FakeReactNativeWebSocket.instances[1]!;
    openedRaw.emitOpen();
    openedRaw.emitFailed("Expected HTTP 101 response but was '401 Unauthorized'");
    expect(opened.upgradeStatus).toBeUndefined();
  });

  it.effect(
    "surfaces pre-open handshake refusal through Effect Socket with upgradeStatus set",
    () =>
      Effect.gen(function* () {
        FakeReactNativeWebSocket.instances = [];
        const subscribed = yield* Queue.unbounded<void>();
        const socket = new AndroidConnection(
          FakeReactNativeWebSocket as unknown as ReactNativeWebSocketConstructor,
          "wss://host.example.test/ws",
          undefined,
          { authorization: "DPoP tok-1", dpop: "proof-1" },
        );
        const raw = FakeReactNativeWebSocket.instances[0]!;
        const attach = socket.addEventListener.bind(socket);
        socket.addEventListener = (type, listener, options) => {
          attach(type, listener, options);
          if (type === "open") Queue.offerUnsafe(subscribed, undefined);
        };
        const effectSocket = yield* Socket.fromWebSocket(Effect.succeed(socket));
        const readerFiber = yield* Effect.forkChild(
          Effect.flip(Effect.scoped(effectSocket.reader)),
        );
        yield* Queue.take(subscribed);
        raw.emitFailed("Expected HTTP 101 response but was '403 Forbidden'");
        const error = yield* Fiber.join(readerFiber);
        expect(error.reason._tag).toBe("SocketOpenError");
        expect(socket.upgradeStatus).toBe(403);
      }),
  );
});
