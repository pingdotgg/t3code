import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));

import { openLaunchPaintGate, shutLaunchPaintGate } from "../lib/launchPaintGate";
import * as NativeWebSocket from "./nativeWebSocket.ios";

function setup() {
  const listeners = new Map<string, (event: never) => void>();
  let nextId = 7;
  const native = {
    connect: vi.fn(() => nextId++),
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

  it("holds messages for a launch, but not the open, sends or close", () => {
    const { native, emit, socket, events, id } = setup();
    shutLaunchPaintGate();
    try {
      emit("open", { id });
      socket.send("request");
      emit("message", { id, text: "first" });
      emit("message", { id, text: "second" });
      expect(native.sendText).toHaveBeenCalledWith(id, "request");
      expect(events).toEqual([{ type: "open" }]);
      emit("close", { id, code: 1000, reason: "", wasClean: true });
      expect(events.slice(1)).toEqual([
        { type: "message", data: "first" },
        { type: "message", data: "second" },
        { type: "close", code: 1000, reason: "", wasClean: true },
      ]);
    } finally {
      openLaunchPaintGate();
    }
  });

  it("gives up held messages before the client closes the socket", () => {
    const { native, emit, socket, events, id } = setup();
    shutLaunchPaintGate();
    try {
      emit("open", { id });
      emit("message", { id, text: "last" });
      socket.close();
      expect(events).toEqual([{ type: "open" }, { type: "message", data: "last" }]);
      expect(native.close).toHaveBeenCalledOnce();
      emit("message", { id, text: "late" });
      openLaunchPaintGate();
      expect(events).toHaveLength(2);
    } finally {
      openLaunchPaintGate();
    }
  });

  it("delivers every held message when a listener throws or closes the socket", () => {
    const { emit, socket, events, id } = setup();
    const seen: Array<unknown> = [];
    vi.useFakeTimers();
    shutLaunchPaintGate();
    try {
      // Ahead of the listener that sees what is left.
      for (const type of ["first", "second"]) {
        socket.addEventListener("message", (event) => {
          if (event.data !== type) return;
          if (type === "second") throw new Error("unreadable");
          socket.close();
        });
      }
      socket.addEventListener("message", (event) => seen.push(event.data));
      emit("open", { id });
      for (const text of ["first", "second", "third"]) emit("message", { id, text });
      openLaunchPaintGate();
      emit("message", { id, text: "late" });
      expect(seen).toEqual(["first", "second", "third"]);
      expect(events.slice(1).map(({ data }) => data)).toEqual(seen);
      expect(() => vi.runAllTimers()).toThrow("unreadable");
    } finally {
      openLaunchPaintGate();
      vi.useRealTimers();
    }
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
