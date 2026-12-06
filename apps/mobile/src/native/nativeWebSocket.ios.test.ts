import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
const headers = { authorization: "Bearer token" };

/** Opens a socket that claims the launch socket native dialed before JS ran. */
function claimEarly(
  claim: Partial<NativeWebSocket.EarlyConnectionClaim> & { readonly id: number },
) {
  const context = setup();
  Object.assign(context.native, {
    claimEarlyConnection: vi.fn(() => ({
      alreadyOpen: true,
      alreadyClosed: false,
      sentBootstrapFrames: 1,
      bufferedMessages: [],
      bufferOverflowed: false,
      ...claim,
    })),
    earlyConnectionStatus: () => ({ outcome: "claimed" as const }),
  });
  const claimed = new NativeWebSocket.Connection(context.sockets, "wss://early/ws", [], headers);
  return { ...context, claimed };
}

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

  it("closes open sockets and stops listening when disposed", () => {
    const { native, emit, socket, sockets, events, id } = setup();
    emit("open", { id });
    sockets.dispose();
    expect(native.close).toHaveBeenCalledWith(id, 1001, "");
    expect(socket.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    expect(events.at(-1)).toEqual({ type: "close", code: 1001, reason: "", wasClean: false });
    expect(emit("message", { id, text: "late" })).toBeUndefined();
  });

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
});

describe("early launch socket", () => {
  it("claims the socket native dialed, and dials a fresh one for any other URL", () => {
    const { native, emit, sockets } = setup();
    const claimEarlyConnection = vi.fn((url: string) => (url === "wss://early/ws" ? 3 : null));
    Object.assign(native, {
      claimEarlyConnection,
      earlyConnectionStatus: () => ({ outcome: "pending" as const }),
    });
    const open = (url: string) => new NativeWebSocket.Connection(sockets, url, [], headers);

    open("wss://other/ws");
    expect(native.connectWithHeaders).toHaveBeenCalledWith("wss://other/ws", [], headers);

    const claimed = open("wss://early/ws");
    const events: Array<unknown> = [];
    claimed.addEventListener("message", (event) => events.push(event.data));
    expect(claimEarlyConnection).toHaveBeenLastCalledWith("wss://early/ws", [], headers);
    expect(native.connectWithHeaders).toHaveBeenCalledTimes(1);
    emit("open", { id: 3 });
    emit("message", { id: 3, text: "reply" });
    expect(events).toEqual(["reply"]);
  });

  it("keeps buffered frames until a listener attaches, then delivers them before live frames", async () => {
    const { native, emit, claimed } = claimEarly({
      id: 49,
      bufferedMessages: [
        { type: "text", data: "buffered-1" },
        { type: "text", data: "buffered-2" },
      ],
    });
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.OPEN);

    // The reader attaches several microtasks after the claim, and a live frame arrives first.
    await flushMicrotasks();
    emit("message", { id: 49, text: "live-3" });
    await flushMicrotasks();

    const received: Array<unknown> = [];
    claimed.addEventListener("message", (event) => received.push(event.data));
    await flushMicrotasks();
    expect(received).toEqual(["buffered-1", "buffered-2", "live-3"]);

    claimed.send("ping");
    expect(native.sendText).toHaveBeenCalledWith(49, "ping");
  });

  it("keeps an error and close that came before any listener, and sends nothing after them", async () => {
    const { native, emit, claimed } = claimEarly({
      id: 50,
      bufferedMessages: [{ type: "text", data: "buffered-before-drop" }],
    });

    emit("error", { id: 50, message: "connection reset" });
    emit("close", { id: 50, code: 1006, reason: "", wasClean: false });
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    claimed.send("after-native-close");
    expect(native.sendText).not.toHaveBeenCalled();

    const events: Array<Record<string, unknown>> = [];
    for (const type of ["message", "error", "close"] as const) {
      claimed.addEventListener(type, (event) => events.push({ ...event }));
    }
    await flushMicrotasks();

    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSED);
    expect(events).toEqual([
      { type: "message", data: "buffered-before-drop" },
      { type: "error", message: "connection reset" },
      { type: "close", code: 1006, reason: "", wasClean: false },
    ]);
  });

  it("drains a claimed socket that native already closed, without sending on it", async () => {
    const { native, claimed } = claimEarly({
      id: 91,
      alreadyClosed: true,
      closeCode: 1001,
      closeReason: "gone",
      bufferedMessages: [{ type: "text", data: "tail" }],
    });
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    claimed.send("should-drop");
    expect(native.sendText).not.toHaveBeenCalled();

    const received: Array<unknown> = [];
    claimed.addEventListener("message", (event) => received.push(event.data));
    claimed.addEventListener("close", (event) => received.push(event.code));
    await flushMicrotasks();

    expect(received).toEqual(["tail", 1001]);
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSED);
  });

  it("closes with 1008 when frames overflow the buffer before a listener attaches", async () => {
    const { native, emit, claimed } = claimEarly({ id: 92 });
    for (let i = 0; i < 512; i += 1) emit("message", { id: 92, text: `frame-${i}` });
    expect(native.close).not.toHaveBeenCalled();

    emit("message", { id: 92, text: "one-too-many" });
    expect(claimed.bufferOverflowed).toBe(true);
    expect(claimed.readyState).toBe(NativeWebSocket.Connection.CLOSING);
    expect(native.close).toHaveBeenCalledWith(92, 1008, "Early WebSocket buffer overflow");

    emit("close", {
      id: 92,
      code: 1008,
      reason: "Early WebSocket buffer overflow",
      wasClean: true,
    });
    const lateClose: Array<number | undefined> = [];
    claimed.addEventListener("close", (event) => lateClose.push(event.code));
    await flushMicrotasks();
    expect(lateClose).toEqual([1008]);
  });
});
