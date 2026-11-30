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
