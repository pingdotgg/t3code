import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));

import * as NativeWebSocket from "./nativeWebSocket.ios";

function setup() {
  const listeners = new Map<string, (event: never) => void>();
  let nextId = 7;
  const native = {
    connect: vi.fn(() => nextId++),
    connectWithHeaders: vi.fn(() => nextId++),
    sendText: vi.fn(),
    sendBinary: vi.fn(),
    close: vi.fn(),
    addListener: vi.fn((event: string, listener: (event: never) => void) => {
      listeners.set(event, listener);
      return { remove: () => listeners.delete(event) };
    }),
  } satisfies NativeWebSocket.NativeModule;
  const emit = (event: "open" | "message" | "error" | "close", payload: Record<string, unknown>) =>
    listeners.get(event)?.(payload as never);
  const sockets = new NativeWebSocket.Sockets(native);
  const events: Array<Record<string, unknown>> = [];
  const socket = new NativeWebSocket.Connection(sockets, "ws://host/ws", ["t3"]);
  for (const type of ["open", "message", "error", "close"] as const) {
    socket.addEventListener(type, (event) => events.push({ ...event }));
  }
  return { native, emit, socket, events, sockets, id: 7 };
}

const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve());

describe("NativeWebSocket", () => {
  it("opens, then delivers text and binary frames as string and ArrayBuffer", () => {
    const { native, emit, socket, events, id } = setup();
    expect(native.connect).toHaveBeenCalledWith("ws://host/ws", ["t3"]);
    expect(socket.readyState).toBe(NativeWebSocket.Connection.CONNECTING);
    expect(() => socket.send("early")).toThrow(/connecting/);

    emit("open", { id });
    expect(socket.readyState).toBe(NativeWebSocket.Connection.OPEN);

    const bytes = new Uint8Array([1, 2, 3]);
    emit("message", { id, text: "hello" });
    emit("message", { id, data: bytes.subarray(1) });
    emit("message", { id: id + 1, text: "other socket" });
    expect(events).toEqual([
      { type: "open" },
      { type: "message", data: "hello" },
      { type: "message", data: new Uint8Array([2, 3]) },
    ]);

    socket.send("out");
    socket.send(bytes);
    expect(native.sendText).toHaveBeenCalledWith(id, "out");
    expect(native.sendBinary).toHaveBeenCalledWith(id, bytes);
  });

  it("reports the server's close frame once and ignores later events", () => {
    const { emit, socket, events, id } = setup();
    emit("open", { id });
    emit("close", { id, code: 1001, reason: "going away", wasClean: true });
    emit("close", { id, code: 1006, reason: "", wasClean: false });
    emit("message", { id, text: "late" });
    expect(socket.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    expect(events.slice(1)).toEqual([
      { type: "close", code: 1001, reason: "going away", wasClean: true },
    ]);
  });

  it("fires error before close when the handshake fails", () => {
    const { emit, events, id } = setup();
    emit("error", { id, message: "connection refused" });
    emit("close", { id, code: 1006, reason: "", wasClean: false });
    expect(events).toEqual([
      { type: "error", message: "connection refused" },
      { type: "close", code: 1006, reason: "", wasClean: false },
    ]);
  });

  it("keeps the status of a refused upgrade, not of a later failure", () => {
    const { emit, socket, id } = setup();
    emit("error", { id, message: "bad response", status: 401 });
    expect(socket.upgradeStatus).toBe(401);

    const opened = setup();
    opened.emit("open", { id: opened.id });
    opened.emit("error", { id: opened.id, message: "reset", status: 500 });
    expect(opened.socket.upgradeStatus).toBeUndefined();
  });

  it.effect("sends upgrade headers through a native build that supports them", () =>
    Effect.gen(function* () {
      const { native } = setup();
      const makeSocket = yield* Socket.WebSocketConstructor.pipe(
        Effect.provide(NativeWebSocket.layerFromModule(native)),
      );
      makeSocket("wss://host/ws", { headers: { authorization: "Bearer token" } });

      expect(native.connectWithHeaders).toHaveBeenCalledWith("wss://host/ws", [], {
        authorization: "Bearer token",
      });
    }).pipe(Effect.scoped),
  );

  it("checks hasMatchingEarlySocket synchronously to skip redundant DPoP minting", () => {
    const { native, sockets } = setup();
    const hasMatchingEarlySocket = vi.fn(
      (url: string, protocols: ReadonlyArray<string>, authorization: string) =>
        url === "wss://early/ws?frameParts=1" &&
        protocols.length === 0 &&
        authorization === "DPoP access-token",
    );
    Object.assign(native, { hasMatchingEarlySocket });

    expect(
      sockets.hasMatchingEarlySocket("wss://early/ws?frameParts=1", [], "DPoP access-token"),
    ).toBe(true);
    expect(
      sockets.hasMatchingEarlySocket("wss://early/ws?frameParts=1", [], "DPoP wrong-token"),
    ).toBe(false);
    expect(
      sockets.hasMatchingEarlySocket("wss://other/ws?frameParts=1", [], "DPoP access-token"),
    ).toBe(false);
  });

  it("synchronously marks readyState OPEN and drains buffered text + binary messages in FIFO order before live frames", async () => {
    const { native, emit, sockets } = setup();
    const binaryPayload = new Uint8Array([10, 20, 30, 40]);
    const sentPayloads = [
      JSON.stringify({ _tag: "Request", id: "boot:1", tag: "subscribeServerConfig", payload: {} }),
      JSON.stringify({ _tag: "Request", id: "boot:2", tag: "subscribeShell", payload: {} }),
    ];
    const claimEarlyConnection = vi.fn(() => ({
      id: 42,
      alreadyOpen: true,
      alreadyClosed: false,
      sentBootstrapFrames: sentPayloads.length,
      sentBootstrapFramePayloads: sentPayloads,
      bufferedMessages: [
        { type: "text" as const, data: '{"id":1,"result":"config"}' },
        { type: "binary" as const, data: Base64.encode(binaryPayload) },
      ],
      bufferOverflowed: false,
    }));
    Object.assign(native, {
      claimEarlyConnection,
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const headers = { authorization: "DPoP access-token" };
    const claimed = new NativeWebSocket.Connection(
      sockets,
      "wss://early/ws?frameParts=1",
      [],
      headers,
    );

    // Synchronous state is immediately available without awaiting native-to-JS "open" events.
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.OPEN);
    expect(claimed.earlyClaimed).toBe(true);
    expect(claimed.sentBootstrapFrames).toBe(2);
    expect(claimed.sentBootstrapFramePayloads).toEqual(sentPayloads);
    expect(claimed.bufferOverflowed).toBe(false);
    expect(native.connectWithHeaders).not.toHaveBeenCalled();

    // Multiple synchronously attached listeners (like RpcSession counter + Effect Socket reader)
    // both receive all buffered frames.
    const listenerA: Array<unknown> = [];
    const listenerB: Array<unknown> = [];
    claimed.addEventListener("message", (event) => listenerA.push(event.data));
    claimed.addEventListener("message", (event) => listenerB.push(event.data));

    await flushMicrotasks();

    // Live frame arrives after buffered frames.
    emit("message", { id: 42, text: '{"id":2,"result":"live"}' });

    expect(listenerA).toEqual([
      '{"id":1,"result":"config"}',
      binaryPayload,
      '{"id":2,"result":"live"}',
    ]);
    expect(listenerB).toEqual(listenerA);

    // Sending works immediately because readyState is already OPEN.
    claimed.send("ping");
    expect(native.sendText).toHaveBeenCalledWith(42, "ping");
  });

  it("tells the benchmark probe when native refused the launch dial and JS dialed instead", () => {
    const { native, sockets } = setup();
    const marks: Array<string> = [];
    const probeHost = globalThis as { __t3PerfProbe?: { mark: (name: string) => void } };
    probeHost.__t3PerfProbe = { mark: (name) => marks.push(name) };
    try {
      // A stale launch hint leaves native with nothing to claim and no dial in flight.
      Object.assign(native, {
        claimEarlyConnection: vi.fn(() => null),
        earlyConnectionStatus: () => ({ outcome: "none" as const }),
      });
      const headers = { authorization: "DPoP access-token" };
      const dialed = new NativeWebSocket.Connection(sockets, "wss://moved/ws", [], headers);

      expect(dialed.earlyClaimed).toBe(false);
      expect(native.connectWithHeaders).toHaveBeenCalledWith("wss://moved/ws", [], headers);
      expect(marks).toEqual(["early-socket:none"]);
    } finally {
      delete probeHost.__t3PerfProbe;
    }
  });

  it("exposes empty sentBootstrapFramePayloads when claimed before open and undefined on non-early sockets", () => {
    const { native, socket, sockets } = setup();
    expect(socket.earlyClaimed).toBe(false);
    expect(socket.sentBootstrapFramePayloads).toBeUndefined();

    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 43,
        alreadyOpen: false,
        alreadyClosed: false,
        sentBootstrapFrames: 0,
        sentBootstrapFramePayloads: [],
        bufferedMessages: [],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const claimed = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CONNECTING);
    expect(claimed.earlyClaimed).toBe(true);
    expect(claimed.sentBootstrapFrames).toBe(0);
    expect(claimed.sentBootstrapFramePayloads).toEqual([]);
  });

  it("retains buffered messages across multiple microtasks until the first message listener attaches", async () => {
    const { native, emit, sockets } = setup();
    const binaryPayload = new Uint8Array([1, 2, 3, 4]);
    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 49,
        alreadyOpen: true,
        alreadyClosed: false,
        sentBootstrapFrames: 2,
        sentBootstrapFramePayloads: [
          JSON.stringify({ _tag: "Request", id: "boot:1", tag: "subscribeServerConfig" }),
          JSON.stringify({ _tag: "Request", id: "boot:2", tag: "subscribeShell" }),
        ],
        bufferedMessages: [
          { type: "text" as const, data: "buffered-1" },
          { type: "binary" as const, data: Base64.encode(binaryPayload) },
          { type: "text" as const, data: "buffered-3" },
        ],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const claimed = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });

    // Yield several microtask turns before attaching any listener; a constructor-scheduled flush
    // would have already dropped all buffered messages into zero listeners.
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }

    // Even a live frame arriving before the listener attaches stays ordered behind buffered frames.
    emit("message", { id: 49, text: "live-4" });
    await flushMicrotasks();

    const received: Array<unknown> = [];
    claimed.addEventListener("message", (event) => received.push(event.data));
    await flushMicrotasks();

    expect(received).toEqual(["buffered-1", binaryPayload, "buffered-3", "live-4"]);
  });

  it("preserves buffered close and error across microtasks until matching listeners attach", async () => {
    const { native, emit, sockets } = setup();
    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 50,
        alreadyOpen: true,
        alreadyClosed: false,
        sentBootstrapFrames: 1,
        sentBootstrapFramePayloads: [
          JSON.stringify({ _tag: "Request", id: "boot:1", tag: "subscribeShell" }),
        ],
        bufferedMessages: [{ type: "text" as const, data: "buffered-before-drop" }],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const claimed = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });

    // Socket errors and closes before any JS listener attaches.
    emit("error", { id: 50, message: "connection reset" });
    emit("close", { id: 50, code: 1006, reason: "", wasClean: false });
    // The transport is gone, so a write must not reach native while the buffered frame waits.
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    claimed.send("after-native-close");
    expect(native.sendText).not.toHaveBeenCalled();
    await flushMicrotasks();

    const events: Array<Record<string, unknown>> = [];
    claimed.addEventListener("message", (event) => events.push({ ...event }));
    await flushMicrotasks();
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    expect(events).toEqual([{ type: "message", data: "buffered-before-drop" }]);

    claimed.addEventListener("error", (event) => events.push({ ...event }));
    claimed.addEventListener("close", (event) => events.push({ ...event }));
    await flushMicrotasks();

    expect(events).toEqual([
      { type: "message", data: "buffered-before-drop" },
      { type: "error", message: "connection reset" },
      { type: "close", code: 1006, reason: "", wasClean: false },
    ]);
  });

  it("preserves strict FIFO order without duplication when a live message arrives before the microtask flushes", async () => {
    const { native, emit, sockets } = setup();
    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 55,
        alreadyOpen: true,
        alreadyClosed: false,
        sentBootstrapFrames: 2,
        bufferedMessages: [
          { type: "text" as const, data: "buffered-1" },
          { type: "text" as const, data: "buffered-2" },
        ],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const claimed = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    const received: Array<unknown> = [];
    claimed.addEventListener("message", (event) => received.push(event.data));

    // Emit a live frame synchronously BEFORE microtasks drain.
    emit("message", { id: 55, text: "live-3" });
    await flushMicrotasks();

    expect(received).toEqual(["buffered-1", "buffered-2", "live-3"]);
  });

  it("supports synchronous drainBufferedMessages without double-emitting on the microtask", async () => {
    const { native, emit, sockets } = setup();
    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 61,
        alreadyOpen: true,
        alreadyClosed: false,
        sentBootstrapFrames: 1,
        bufferedMessages: [{ type: "text" as const, data: "sync-first" }],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const claimed = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    expect(claimed.drainBufferedMessages()).toEqual(["sync-first"]);
    expect(claimed.drainBufferedMessages()).toEqual([]);

    const received: Array<unknown> = [];
    claimed.addEventListener("message", (event) => received.push(event.data));
    await flushMicrotasks();
    emit("message", { id: 61, text: "live-next" });

    expect(received).toEqual(["live-next"]);
  });

  it("handles alreadyClosed early claims both with and without buffered messages", async () => {
    const withBuffered = setup();
    Object.assign(withBuffered.native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 70,
        alreadyOpen: true,
        alreadyClosed: true,
        closeCode: 1001,
        closeReason: "server restarting",
        sentBootstrapFrames: 2,
        bufferedMessages: [{ type: "text" as const, data: "final-frame" }],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const sock1 = new NativeWebSocket.Connection(withBuffered.sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    const events1: Array<Record<string, unknown>> = [];
    sock1.addEventListener("message", (event) => events1.push({ ...event }));
    sock1.addEventListener("close", (event) => events1.push({ ...event }));

    await flushMicrotasks();
    expect(sock1.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    expect(events1).toEqual([
      { type: "message", data: "final-frame" },
      { type: "close", code: 1001, reason: "server restarting", wasClean: true },
    ]);

    const withoutBuffered = setup();
    Object.assign(withoutBuffered.native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 71,
        alreadyOpen: true,
        alreadyClosed: true,
        closeCode: 1006,
        closeReason: "",
        sentBootstrapFrames: 1,
        bufferedMessages: [],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const sock2 = new NativeWebSocket.Connection(withoutBuffered.sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    expect(sock2.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    const events2: Array<Record<string, unknown>> = [];
    sock2.addEventListener("close", (event) => events2.push({ ...event }));

    await flushMicrotasks();
    expect(events2).toEqual([{ type: "close", code: 1006, reason: "", wasClean: false }]);
  });

  it("claims the early socket even after another environment missed while still pending, including legacy numeric claim ids", () => {
    const { native, emit, sockets } = setup();
    let outcome: NativeWebSocket.EarlyConnectionStatus["outcome"] = "pending";
    const claimEarlyConnection = vi.fn((url: string) => {
      if (url !== "wss://early/ws") return null;
      outcome = "claimed";
      return 3;
    });
    Object.assign(native, {
      claimEarlyConnection,
      earlyConnectionStatus: () => ({ outcome }),
    });
    const headers = { authorization: "Bearer token" };

    const open = (url: string) => new NativeWebSocket.Connection(sockets, url, [], headers);
    open("wss://other/ws");
    expect(native.connectWithHeaders).toHaveBeenCalledTimes(1);

    const claimed = open("wss://early/ws");
    const events: Array<unknown> = [];
    claimed.addEventListener("message", (event) => events.push(event));
    expect(claimEarlyConnection).toHaveBeenLastCalledWith("wss://early/ws", [], headers);
    expect(native.connectWithHeaders).toHaveBeenCalledTimes(1);
    emit("open", { id: 3 });
    emit("message", { id: 3, text: "buffered" });
    expect(events).toEqual([{ type: "message", data: "buffered" }]);

    open("wss://early/ws");
    expect(claimEarlyConnection).toHaveBeenCalledTimes(2);
    expect(native.connectWithHeaders).toHaveBeenCalledTimes(2);
  });

  it("stops claiming and dials a fresh socket once the early socket overflowed", () => {
    const { native, sockets } = setup();
    const claimEarlyConnection = vi.fn(() => null);
    Object.assign(native, {
      claimEarlyConnection,
      earlyConnectionStatus: () => ({ outcome: "overflow" as const, bufferOverflowed: true }),
    });
    const headers = { authorization: "Bearer token" };
    const first = new NativeWebSocket.Connection(sockets, "wss://host/ws", [], headers);
    const second = new NativeWebSocket.Connection(sockets, "wss://host/ws", [], headers);
    expect(first.earlyClaimed).toBe(false);
    expect(first.sentBootstrapFramePayloads).toBeUndefined();
    expect(second.earlyClaimed).toBe(false);
    expect(claimEarlyConnection).toHaveBeenCalledTimes(1);
    expect(native.connectWithHeaders).toHaveBeenCalledTimes(2);
  });

  it("stops claiming once the early socket closed unclaimed", () => {
    const { native, sockets } = setup();
    const claimEarlyConnection = vi.fn(() => null);
    Object.assign(native, {
      claimEarlyConnection,
      earlyConnectionStatus: () => ({ outcome: "refused" as const }),
    });
    const headers = { authorization: "Bearer token" };
    const open = () => new NativeWebSocket.Connection(sockets, "wss://host/ws", [], headers);
    expect(open().url).toBe(open().url);
    expect(claimEarlyConnection).toHaveBeenCalledTimes(1);
    expect(native.connectWithHeaders).toHaveBeenCalledTimes(2);
  });

  it("closes through the native module once and honours once listeners", () => {
    const { native, emit, socket, id } = setup();
    const once = vi.fn();
    const always = vi.fn();
    socket.addEventListener("close", once, { once: true });
    socket.addEventListener("close", always);
    socket.addEventListener("close", always);
    emit("open", { id });
    socket.close(1000, "done");
    socket.close(1000, "again");
    expect(socket.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(native.close).toHaveBeenCalledWith(id, 1000, "done");
    expect(() => socket.send("after close")).not.toThrow();
    expect(native.sendText).not.toHaveBeenCalled();

    socket.removeEventListener("close", always);
    emit("close", { id, code: 1000, reason: "", wasClean: true });
    expect(once).toHaveBeenCalledTimes(1);
    expect(always).not.toHaveBeenCalled();
  });

  it("snapshots listeners and isolates exceptions during dispatch", () => {
    const { emit, socket, id } = setup();
    emit("open", { id });
    const seen: Array<string> = [];
    const addedLater = () => seen.push("later");
    socket.addEventListener("message", () => {
      seen.push("first");
      socket.addEventListener("message", addedLater);
      throw new Error("boom");
    });
    socket.addEventListener("message", (event) => {
      seen.push(`second:${String(event.data)}`);
    });

    emit("message", { id, text: "hello" });
    expect(seen).toEqual(["first", "second:hello"]);
  });

  it("closes open sockets and stops listening when disposed", () => {
    const { native, emit, socket, sockets, events, id } = setup();
    emit("open", { id });
    sockets.dispose();
    expect(native.close).toHaveBeenCalledWith(id, 1001, "");
    expect(socket.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    expect(events.at(-1)).toEqual({ type: "close", code: 1001, reason: "", wasClean: false });
    expect(emit("message", { id, text: "late" })).toBeUndefined();
  });

  it.effect(
    "streams alreadyOpen early-socket buffered messages and live frames cleanly through Effect Socket even after microtask yields",
    () =>
      Effect.gen(function* () {
        const { native, emit, sockets } = setup();
        const sentPayloads = [
          JSON.stringify({ _tag: "Request", id: "boot:1", tag: "subscribeServerConfig" }),
          JSON.stringify({ _tag: "Request", id: "boot:2", tag: "subscribeShell" }),
        ];
        Object.assign(native, {
          claimEarlyConnection: vi.fn(() => ({
            id: 88,
            alreadyOpen: true,
            alreadyClosed: false,
            sentBootstrapFrames: sentPayloads.length,
            sentBootstrapFramePayloads: sentPayloads,
            bufferedMessages: [{ type: "text" as const, data: "boot-reply" }],
            bufferOverflowed: false,
          })),
          earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
        });

        const claimed = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
          authorization: "Bearer token",
        });
        expect(claimed.sentBootstrapFramePayloads).toEqual(sentPayloads);

        // Yield multiple microtasks before Effect Socket attaches its listeners.
        yield* Effect.promise(() => flushMicrotasks().then(flushMicrotasks));

        const effectSocket = yield* Socket.fromWebSocket(Effect.succeed(claimed));
        const reader = yield* effectSocket.reader;

        // First pull resolves immediately with the buffered frame without any "open" event!
        expect(yield* reader.pull).toEqual(["boot-reply"]);

        emit("message", { id: 88, text: "live-reply" });
        emit("close", { id: 88, code: 1000, reason: "done", wasClean: true });
        expect(yield* reader.pull).toEqual(["live-reply"]);
        const error = yield* Effect.flip(reader.pull);
        expect(error.reason).toMatchObject({
          _tag: "SocketCloseError",
          code: 1000,
          closeReason: "done",
        });
      }),
  );

  it.effect("surfaces a server close through Effect's socket as SocketCloseError", () =>
    Effect.gen(function* () {
      const { emit, socket, id } = setup();
      emit("open", { id });
      const effectSocket = yield* Socket.fromWebSocket(Effect.succeed(socket));
      const reader = yield* effectSocket.reader;
      emit("message", { id, text: "hi" });
      emit("close", { id, code: 1011, reason: "boom", wasClean: true });
      expect(yield* reader.pull).toEqual(["hi"]);
      const error = yield* Effect.flip(reader.pull);
      expect(error.reason).toMatchObject({
        _tag: "SocketCloseError",
        code: 1011,
        closeReason: "boom",
      });
    }),
  );

  it("blocks sends on already-closed or closing early claims while still draining buffered frames", async () => {
    const { native, sockets } = setup();
    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 91,
        alreadyOpen: true,
        alreadyClosed: true,
        closeCode: 1001,
        closeReason: "gone",
        sentBootstrapFrames: 1,
        bufferedMessages: [{ type: "text" as const, data: "tail" }],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const sock = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    expect(sock.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    sock.send("should-drop");
    expect(native.sendText).not.toHaveBeenCalled();

    const received: Array<string> = [];
    const closed: Array<number | undefined> = [];
    sock.addEventListener("message", (event) => received.push(String(event.data)));
    sock.addEventListener("close", (event) => closed.push(event.code));
    await flushMicrotasks();

    expect(received).toEqual(["tail"]);
    expect(closed).toEqual([1001]);
    expect(sock.readyState).toBe(NativeWebSocket.Connection.CLOSED);
  });

  it("bounds post-claim buffered frames, closes on overflow, and delivers the retained close to late listeners", async () => {
    const { native, emit, sockets } = setup();
    Object.assign(native, {
      claimEarlyConnection: vi.fn(() => ({
        id: 92,
        alreadyOpen: true,
        alreadyClosed: false,
        sentBootstrapFrames: 1,
        bufferedMessages: [],
        bufferOverflowed: false,
      })),
      earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
    });

    const sock = new NativeWebSocket.Connection(sockets, "wss://early/ws", [], {
      authorization: "Bearer token",
    });
    for (let i = 0; i < 512; i += 1) {
      emit("message", { id: 92, text: `frame-${i}` });
    }
    expect(sock.bufferOverflowed).toBe(false);
    expect(native.close).not.toHaveBeenCalled();

    emit("message", { id: 92, text: "frame-512-overflow" });
    expect(sock.bufferOverflowed).toBe(true);
    expect(sock.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    expect(native.close).toHaveBeenCalledWith(92, 1008, "Early WebSocket buffer overflow");

    // Native close arrives before any JS close listener attaches; a late listener still receives it.
    emit("close", {
      id: 92,
      code: 1008,
      reason: "Early WebSocket buffer overflow",
      wasClean: true,
    });
    expect(sock.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    const lateClose: Array<number | undefined> = [];
    sock.addEventListener("close", (event) => lateClose.push(event.code));
    await flushMicrotasks();
    expect(lateClose).toEqual([1008]);
  });
});
