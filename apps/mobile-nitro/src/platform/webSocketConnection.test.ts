import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Socket from "effect/socket/Socket";

import { makeConstructor, type NativeSocket } from "./webSocketConnection.ts";

class FakeNativeSocket implements NativeSocket {
  readonly sent: Array<string | ArrayBuffer> = [];
  inFlight = 0;
  maxInFlight = 0;
  #onSent: ((count: number) => void) | undefined;
  closed = false;
  readonly #opened = new Set<() => void>();
  readonly #messages = new Set<(data: string | ArrayBuffer) => void>();
  readonly #closedListeners = new Set<() => void>();
  readonly #errors = new Set<(error: Error) => void>();

  // Resolves asynchronously, as the transport does, so overlapping sends would show in maxInFlight.
  async send(data: string | ArrayBuffer): Promise<void> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await Promise.resolve();
    this.inFlight--;
    this.sent.push(data);
    this.#onSent?.(this.sent.length);
  }
  sentCount(count: number): Promise<void> {
    return new Promise((resolve) => {
      this.#onSent = (sent) => {
        if (sent >= count) resolve();
      };
    });
  }
  close(): void {
    this.closed = true;
    this.emitClosed();
  }
  addOnOpenedListener(listener: () => void) {
    return this.#add(this.#opened, listener);
  }
  addOnMessageReceivedListener(listener: (data: string | ArrayBuffer) => void) {
    return this.#add(this.#messages, listener);
  }
  addOnClosedListener(listener: () => void) {
    return this.#add(this.#closedListeners, listener);
  }
  addOnErrorListener(listener: (error: Error) => void) {
    return this.#add(this.#errors, listener);
  }
  emitOpen() {
    for (const listener of this.#opened) listener();
  }
  emitMessage(data: string | ArrayBuffer) {
    for (const listener of this.#messages) listener(data);
  }
  emitError(error: Error) {
    for (const listener of this.#errors) listener(error);
  }
  emitClosed() {
    for (const listener of Array.from(this.#closedListeners)) listener();
  }
  #add<A>(set: Set<A>, listener: A) {
    set.add(listener);
    return { remove: () => void set.delete(listener) };
  }
}

const connect = (native: FakeNativeSocket) =>
  Socket.makeWebSocket("ws://host.test/ws").pipe(
    Effect.provideService(
      Socket.WebSocketConstructor,
      makeConstructor(() => native),
    ),
  );

const open = (native: FakeNativeSocket) =>
  Effect.gen(function* () {
    const socket = yield* connect(native);
    const reader = yield* socket.reader.pipe(Effect.forkScoped);
    // The adapter is built when the reader acquires the connection.
    yield* Effect.yieldNow;
    native.emitOpen();
    return { reader: yield* Fiber.join(reader), writer: yield* socket.writer };
  });

it("starts delivering to a listener added during dispatch on the next message", () => {
  const native = new FakeNativeSocket();
  const socket = makeConstructor(() => native)("ws://host.test/ws");
  let received = 0;
  const added = () => received++;
  socket.addEventListener("message", () => socket.addEventListener("message", added));
  native.emitOpen();
  native.emitMessage("first");
  assert.strictEqual(received, 0);
  native.emitMessage("second");
  assert.strictEqual(received, 1);
});

it.effect("keeps Effect's synchronous writes in order across async native sends", () =>
  Effect.gen(function* () {
    const native = new FakeNativeSocket();
    const { reader, writer } = yield* open(native);
    const allSent = native.sentCount(3);
    yield* writer.write("first");
    yield* writer.write(new Uint8Array([1, 2, 3]));
    yield* writer.write("third");
    yield* Effect.promise(() => allSent);
    assert.strictEqual(native.maxInFlight, 1);
    assert.strictEqual(native.sent[0], "first");
    assert.deepStrictEqual([...new Uint8Array(native.sent[1] as ArrayBuffer)], [1, 2, 3]);
    assert.strictEqual(native.sent[2], "third");

    native.emitMessage("hello");
    assert.deepStrictEqual(yield* reader.pull, ["hello"]);
  }).pipe(Effect.scoped),
);

it.effect("fails the reader when the native socket errors", () =>
  Effect.gen(function* () {
    const native = new FakeNativeSocket();
    const { reader } = yield* open(native);
    native.emitError(new Error("connection reset"));
    native.emitClosed();
    const error = yield* Effect.flip(reader.pull);
    assert.strictEqual(error.reason._tag, "SocketReadError");
  }).pipe(Effect.scoped),
);

it.effect("reports a peer close without a status as an abnormal close", () =>
  Effect.gen(function* () {
    const native = new FakeNativeSocket();
    const { reader } = yield* open(native);
    native.emitClosed();
    const error = yield* Effect.flip(reader.pull);
    const reason = error.reason;
    assert.strictEqual(reason._tag === "SocketCloseError" ? reason.code : null, 1005);
  }).pipe(Effect.scoped),
);

it("forwards custom headers to the native socket factory", () => {
  const native = new FakeNativeSocket();
  let capturedHeaders: Readonly<Record<string, string>> | undefined;
  const ctor = makeConstructor((_url, headers) => {
    capturedHeaders = headers;
    return native;
  });
  ctor("ws://host.test/ws", { headers: { authorization: "Bearer secret" } });
  assert.deepStrictEqual(capturedHeaders, { authorization: "Bearer secret" });
});

it("buffers messages received before open and flushes them right after open", () => {
  const native = new FakeNativeSocket();
  const socket = makeConstructor(() => native)("ws://host.test/ws");
  const events: Array<string> = [];
  socket.addEventListener("open", () => events.push("open"));
  socket.addEventListener("message", (event) =>
    events.push(`message:${String((event as { data?: unknown }).data)}`),
  );

  native.emitMessage("early-1");
  native.emitMessage("early-2");
  assert.deepStrictEqual(events, []);

  native.emitOpen();
  assert.deepStrictEqual(events, ["open", "message:early-1", "message:early-2"]);
});

it.effect("fails and closes when a native send stalls on a half-open socket", () =>
  Effect.gen(function* () {
    const native = new FakeNativeSocket();
    native.send = () => new Promise<void>(() => {});
    const socket = yield* Socket.makeWebSocket("ws://host.test/ws").pipe(
      Effect.provideService(
        Socket.WebSocketConstructor,
        makeConstructor(() => native, { sendTimeoutMs: 20 }),
      ),
    );
    const reader = yield* socket.reader.pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    native.emitOpen();
    const { pull } = yield* Fiber.join(reader);
    const writer = yield* socket.writer;
    yield* writer.write("ping");

    const error = yield* Effect.flip(pull);
    assert.strictEqual(error.reason._tag, "SocketReadError");
    assert.strictEqual(native.closed, true);
  }).pipe(Effect.scoped),
);

it("still closes cleanly when native close throws", () => {
  const native = new FakeNativeSocket();
  native.close = () => {
    throw new Error("already disposed");
  };
  const socket = makeConstructor(() => native)("ws://host.test/ws");
  let closedCode: number | undefined;
  socket.addEventListener("close", (event) => {
    closedCode = (event as { code?: number }).code;
  });
  native.emitOpen();
  socket.close(1000);
  assert.strictEqual(socket.readyState, 3);
  assert.strictEqual(closedCode, 1000);
});

it("holds an early socket's replies and its close until the session listens", async () => {
  const native = new FakeNativeSocket();
  Object.assign(native, { early: { opened: true, sentBootstrapFrames: ["boot"] } });
  const socket = makeConstructor(() => native)("ws://host.test/ws") as Socket.WebSocketLike & {
    readonly sentBootstrapFramePayloads?: ReadonlyArray<string>;
  };
  assert.strictEqual(socket.readyState, 1);
  assert.deepStrictEqual(socket.sentBootstrapFramePayloads, ["boot"]);

  // Native delivers its backlog and the failure before Effect has attached anything.
  native.emitMessage("reply-1");
  native.emitMessage("reply-2");
  native.emitError(new Error("connection reset"));
  native.emitClosed();

  const events: Array<string> = [];
  let sentDuringReplay = false;
  socket.addEventListener("message", (event) => {
    events.push(`message:${String((event as { data?: unknown }).data)}`);
    socket.send("late");
    sentDuringReplay = native.sent.length > 0 || native.inFlight > 0;
  });
  socket.addEventListener("error", () => events.push("error"));
  socket.addEventListener("close", (event) =>
    events.push(`close:${(event as { code?: number }).code}`),
  );
  assert.deepStrictEqual(events, []);

  await Promise.resolve();
  assert.deepStrictEqual(events, ["message:reply-1", "message:reply-2", "error", "close:1006"]);
  // The transport was already gone while the held replies were delivered.
  assert.strictEqual(sentDuringReplay, false);
  assert.strictEqual(socket.readyState, 3);
});

it("reports the HTTP status of a refused upgrade", () => {
  const native = new FakeNativeSocket();
  Object.assign(native, { upgradeStatus: () => 426 });
  const socket = makeConstructor(() => native)("ws://host.test/ws") as Socket.WebSocketLike & {
    readonly upgradeStatus?: number;
  };
  socket.addEventListener("error", () => undefined);
  native.emitError(new Error("bad response"));
  assert.strictEqual(socket.upgradeStatus, 426);
});
