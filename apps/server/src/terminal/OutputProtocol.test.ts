import { assert, describe, it } from "@effect/vitest";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type TerminalAttachStreamEvent,
  TerminalAttachStreamEvent as TerminalAttachStreamEventSchema,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { terminalOutputStream, withOutputWindow } from "./OutputProtocol.ts";

const eventWith = (
  field: "data" | "message" | "threadId",
  text: string,
): TerminalAttachStreamEvent =>
  field === "message"
    ? { threadId: "thread-1", terminalId: "default", type: "error", message: text }
    : {
        threadId: field === "threadId" ? text : "thread-1",
        terminalId: "default",
        type: "output",
        data: field === "data" ? text : "x",
      };

describe("terminal output window", () => {
  const setupOutputWindow = (tag: string, ackWindow: number) =>
    Effect.gen(function* () {
      const group = RpcGroup.make(
        Rpc.make(tag, { success: TerminalAttachStreamEventSchema, stream: true }),
      );
      const output = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const protocol = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (_clientId, response) => Queue.offer(responses, response),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );
      yield* RpcServer.make(group).pipe(
        Effect.provide(group.toLayerHandler(tag, () => Stream.fromQueue(output))),
        Effect.provideService(
          RpcServer.Protocol,
          ackWindow === 1 ? withOutputWindow(protocol) : withOutputWindow(protocol, { ackWindow }),
        ),
        Effect.forkScoped,
      );
      const write = yield* Deferred.await(receive);
      yield* write(0, { _tag: "Request", id: "1", tag, payload: null, headers: [] });
      const ackAfter = (delay: Duration.Input) =>
        TestClock.adjust(delay).pipe(Effect.andThen(write(0, { _tag: "Ack", requestId: "1" })));
      // One prompt Ack shows the round trip. The tests Ack later chunks a second late, as a slow
      // client does, which keeps a terminal window at the size it starts with.
      yield* Queue.offer(output, eventWith("data", "first"));
      yield* TestClock.adjust(0);
      yield* Queue.take(responses);
      yield* ackAfter("10 millis");
      return { output, responses, write, ackAfter };
    });

  it.effect.each([
    {
      tag: WS_METHODS.terminalAttach,
      field: "data",
      size: 1,
      limit: 64,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: WS_METHODS.terminalAttach,
      field: "data",
      size: 64 * 1024,
      limit: 1,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      field: "data",
      size: 64 * 1024,
      limit: 8,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: WS_METHODS.subscribeTerminalMetadata,
      field: "data",
      size: 1,
      limit: 1,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      field: "data",
      size: 1,
      limit: 8,
      ackWindow: 4,
      releasedPerAck: 4,
    },
    {
      tag: WS_METHODS.subscribeTerminalMetadata,
      field: "data",
      size: 1,
      limit: 8,
      ackWindow: 4,
      releasedPerAck: 4,
    },
    {
      tag: WS_METHODS.terminalAttach,
      field: "data",
      size: 1,
      limit: 64,
      ackWindow: 4,
      releasedPerAck: 1,
    },
    {
      tag: WS_METHODS.terminalAttach,
      field: "data",
      size: 64 * 1024,
      limit: 1,
      ackWindow: 4,
      releasedPerAck: 1,
    },
    {
      tag: WS_METHODS.terminalObserve,
      field: "data",
      size: 64 * 1024,
      limit: 1,
      ackWindow: 4,
      releasedPerAck: 1,
    },
  ] as const)(
    "limits $tag ($size-byte $field, ackWindow=$ackWindow) to $limit pending and releases $releasedPerAck per Ack",
    ({ tag, field, size, limit, ackWindow, releasedPerAck }) =>
      Effect.gen(function* () {
        const { output, responses, write, ackAfter } = yield* setupOutputWindow(tag, ackWindow);

        for (let index = 0; index < limit; index++) {
          const value = eventWith(field, String(index).repeat(size));
          yield* Queue.offer(output, value);
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(responses), 1);
          assert.deepEqual(yield* Queue.take(responses), {
            _tag: "Chunk",
            requestId: "1",
            values: [value],
          });
        }

        const cycles = releasedPerAck > 1 ? 2 : 1;
        let nextSeq = limit;
        for (let cycle = 0; cycle < cycles; cycle++) {
          const blockedValue = eventWith(field, String(nextSeq++ % 10).repeat(size));
          yield* Queue.offer(output, blockedValue);
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(responses), 0);

          yield* ackAfter("1 second");
          const resumed = yield* Queue.take(responses);
          assert.equal(resumed._tag, "Chunk");
          if (resumed._tag === "Chunk") assert.deepEqual(resumed.values, [blockedValue]);

          for (let index = 1; index < releasedPerAck; index++) {
            const value = eventWith(field, String(nextSeq++ % 10).repeat(size));
            yield* Queue.offer(output, value);
            yield* TestClock.adjust(0);
            assert.equal(yield* Queue.size(responses), 1);
            assert.deepEqual(yield* Queue.take(responses), {
              _tag: "Chunk",
              requestId: "1",
              values: [value],
            });
          }
        }

        yield* Queue.offer(output, eventWith(field, "j"));
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);
        yield* write(0, { _tag: "Interrupt", requestId: "1" });
        assert.equal((yield* Queue.take(responses))._tag, "Exit");
      }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it.effect.each([WS_METHODS.terminalAttach, WS_METHODS.terminalObserve] as const)(
    "preserves 64 KiB byte backpressure on %s across large chunks with a slow reader when ackWindow=4",
    (tag) =>
      Effect.gen(function* () {
        const { output, responses, write, ackAfter } = yield* setupOutputWindow(tag, 4);

        // Two 40 KiB chunks exceed the 64 KiB cap; a third must block until the slow reader Acks.
        const first = eventWith("data", "a".repeat(40 * 1024));
        const second = eventWith("data", "b".repeat(40 * 1024));
        const third = eventWith("data", "c".repeat(40 * 1024));
        const fourth = eventWith("data", "d".repeat(40 * 1024));

        for (const value of [first, second]) {
          yield* Queue.offer(output, value);
          yield* TestClock.adjust(0);
          assert.deepEqual(yield* Queue.take(responses), {
            _tag: "Chunk",
            requestId: "1",
            values: [value],
          });
        }
        yield* Queue.offer(output, third);
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);

        // A single Ack credits only the first chunk (40 KiB), so chunk 2 remains accounted for
        // and delivering chunk 3 immediately re-engages the 64 KiB cap on chunk 4.
        yield* ackAfter("1 second");
        assert.deepEqual(yield* Queue.take(responses), {
          _tag: "Chunk",
          requestId: "1",
          values: [third],
        });
        yield* Queue.offer(output, fourth);
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);

        // Drain the two in-flight 40 KiB chunks, then verify a 32 KiB + 64 KiB pair never
        // unblocks early when only the 32 KiB chunk is acknowledged.
        yield* ackAfter("1 second");
        assert.deepEqual(yield* Queue.take(responses), {
          _tag: "Chunk",
          requestId: "1",
          values: [fourth],
        });
        yield* ackAfter("1 second");
        yield* ackAfter("1 second");

        const medium = eventWith("data", "m".repeat(32 * 1024));
        const full = eventWith("data", "f".repeat(64 * 1024));
        const afterFull = eventWith("data", "z".repeat(32 * 1024));
        for (const value of [medium, full]) {
          yield* Queue.offer(output, value);
          yield* TestClock.adjust(0);
          assert.deepEqual(yield* Queue.take(responses), {
            _tag: "Chunk",
            requestId: "1",
            values: [value],
          });
        }
        yield* Queue.offer(output, afterFull);
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);

        // Acking the 32 KiB chunk still leaves the 64 KiB chunk unacknowledged, so afterFull stays blocked.
        yield* ackAfter("1 second");
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);

        // Only Acking the 64 KiB chunk releases afterFull.
        yield* ackAfter("1 second");
        assert.deepEqual(yield* Queue.take(responses), {
          _tag: "Chunk",
          requestId: "1",
          values: [afterFull],
        });

        yield* write(0, { _tag: "Interrupt", requestId: "1" });
        assert.equal((yield* Queue.take(responses))._tag, "Exit");
      }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it.effect("grows a terminal window on prompt Acks, shrinks it on late ones or a pause", () =>
    Effect.gen(function* () {
      const { output, responses, ackAfter } = yield* setupOutputWindow(
        WS_METHODS.terminalAttach,
        4,
      );
      const chunk = eventWith("data", "a".repeat(32 * 1024));
      let offered = 0;
      let sent = 0;
      let acked = 0;
      // Offers chunks until the window holds one back. Returns how many have no Ack.
      const fill = Effect.gen(function* () {
        while (true) {
          sent += (yield* Queue.clear(responses)).length;
          if (sent < offered) return sent - acked;
          offered += 1;
          yield* Queue.offer(output, chunk);
          yield* TestClock.adjust(0);
        }
      });
      const roundTrip = (delay: Duration.Input) =>
        Effect.gen(function* () {
          const inFlight = yield* fill;
          yield* TestClock.adjust(delay);
          acked += inFlight;
          for (let index = 0; index < inFlight; index += 1) yield* ackAfter(0);
        });

      assert.equal(yield* fill, 2);
      for (let round = 0; round < 5; round += 1) yield* roundTrip("10 millis");
      assert.equal(yield* fill, 32);
      yield* roundTrip("1 second");
      yield* roundTrip("1 second");
      assert.equal(yield* fill, 2);

      for (let round = 0; round < 5; round += 1) yield* roundTrip("10 millis");
      // One more Ack, for the chunk that the window held back, leaves nothing in flight.
      acked += 1;
      yield* ackAfter("10 millis");
      yield* TestClock.adjust("100 millis");
      assert.equal(yield* fill, 2);
    }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );
});

const output = (data: string, sequence?: number): TerminalAttachStreamEvent => ({
  type: "output",
  threadId: "thread-1",
  terminalId: "default",
  data,
  ...(sequence === undefined ? {} : { sequence }),
});

const snapshot = (history: string): TerminalAttachStreamEvent => ({
  type: "snapshot",
  snapshot: {
    threadId: "thread-1",
    terminalId: "default",
    cwd: "/repo",
    worktreePath: null,
    status: "running",
    pid: 1,
    history,
    exitCode: null,
    exitSignal: null,
    label: "bash",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
});

// Stands in for TerminalManager's fanout: listeners run in publish order and
// may release themselves while it iterates.
const makePublisher = () => {
  const listeners = new Set<(event: TerminalAttachStreamEvent) => Effect.Effect<void>>();
  return {
    listeners,
    subscribe: (
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) =>
      Effect.sync(() => {
        listeners.add(listener);
        const stop = () => {
          listeners.delete(listener);
        };
        registerCleanup?.(stop);
        return stop;
      }),
    publish: (event: TerminalAttachStreamEvent) =>
      Effect.forEach(listeners, (listener) => listener(event), { discard: true }),
  };
};

// Like TerminalManager.attachStream: a snapshot, then live events.
const attach =
  (publisher: ReturnType<typeof makePublisher>, history: string) =>
  (
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup: (stop: () => void) => void,
  ) =>
    publisher
      .subscribe(listener, registerCleanup)
      .pipe(Effect.tap(() => listener(snapshot(history))));

const chunkBytes = (message: RpcMessage.FromServerEncoded) =>
  Buffer.byteLength(JSON.stringify(message));

describe("terminal output stream", () => {
  it.effect("sends replies before terminal output that waits on a full socket", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const socketFull = yield* Deferred.make<void>();
      const drained = yield* Deferred.make<void>();
      const base = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (_clientId, response) =>
              Effect.gen(function* () {
                sent.push("requestId" in response ? String(response.requestId) : response._tag);
                if (sent.length > 1) return;
                yield* Deferred.succeed(socketFull, undefined);
                yield* Deferred.await(drained);
              }),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );
      const protocol = withOutputWindow(base);
      yield* Effect.forkScoped(
        protocol.run(() => Effect.void),
        { startImmediately: true },
      );
      const write = yield* Deferred.await(receive);
      const output = (requestId: string): RpcMessage.ResponseChunkEncoded => ({
        _tag: "Chunk",
        requestId,
        values: [eventWith("data", "x")],
      });
      const exit = (requestId: string): RpcMessage.ResponseExitEncoded => ({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Success", value: null },
      });
      const queue = (response: RpcMessage.FromServerEncoded) =>
        Effect.forkChild(protocol.send(0, response), { startImmediately: true });
      for (const id of ["1", "2", "3"]) {
        yield* write(0, {
          _tag: "Request",
          id,
          tag: WS_METHODS.terminalAttach,
          payload: null,
          headers: [],
        });
      }

      const first = yield* queue(output("1"));
      yield* Deferred.await(socketFull);
      const second = yield* queue(output("2"));
      const closed = yield* queue(output("3"));
      const replies = yield* Effect.forEach(["4", "5"], (id) => queue(exit(id)));
      // A stream that ends while it waits must not keep the turn.
      yield* Fiber.interrupt(closed);
      yield* Deferred.succeed(drained, undefined);
      yield* Fiber.joinAll([first, second, ...replies]);
      yield* protocol.send(0, exit("6"));

      assert.deepEqual(sent, ["1", "4", "5", "2", "6"]);
    }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it.effect.each([WS_METHODS.terminalAttach])(
    "releases only the ACK-stalled subscriber on %s and resumes safely",
    (tag) =>
      Effect.gen(function* () {
        const group = RpcGroup.make(
          Rpc.make(tag, {
            success: TerminalAttachStreamEventSchema,
            stream: true,
          }),
        );
        const publisher = makePublisher();
        const stalled = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
        const healthy = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
        const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
        const protocol = yield* RpcServer.Protocol.make((write) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(receive, write);
            const serialization = yield* RpcSerialization.RpcSerialization;
            return {
              disconnects: yield* Queue.unbounded<number>(),
              send: (clientId, response) =>
                Queue.offer(clientId === 0 ? stalled : healthy, response),
              end: () => Effect.void,
              clientIds: Effect.succeed(new Set([0, 1])),
              initialMessage: Effect.succeedNone,
              supportsAck: true,
              supportsTransferables: false,
              supportsSpanPropagation: false,
              supportsNotifications: true,
              codecFor: serialization.codecFor,
            };
          }),
        );
        const initial = snapshot("");
        yield* RpcServer.make(group).pipe(
          Effect.provide(
            group.toLayerHandler(tag, () =>
              terminalOutputStream(
                (listener, registerCleanup) =>
                  publisher
                    .subscribe(listener, registerCleanup)
                    .pipe(Effect.tap(() => listener(initial))),
                attach(publisher, "fresh history"),
                256 * 1024,
              ),
            ),
          ),
          Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol)),
          Effect.forkScoped,
        );
        const write = yield* Deferred.await(receive);
        // Each event arrives after the batching window, so it is sent on its own.
        const publish = (event: TerminalAttachStreamEvent) =>
          TestClock.adjust("10 millis").pipe(Effect.andThen(publisher.publish(event)));
        const takeChunk = Effect.fnUntraced(function* (queue: typeof stalled) {
          const response = yield* Queue.take(queue);
          assert.equal(response._tag, "Chunk");
          if (response._tag !== "Chunk") throw new Error("Expected an RPC chunk");
          assert.isAtMost(chunkBytes(response), 70 * 1024);
          return response.values;
        });
        yield* write(0, { _tag: "Request", id: "1", tag, payload: null, headers: [] });
        assert.deepEqual(yield* takeChunk(stalled), [initial]);
        yield* write(1, { _tag: "Request", id: "2", tag, payload: null, headers: [] });
        assert.deepEqual(yield* takeChunk(healthy), [initial]);
        yield* write(1, { _tag: "Ack", requestId: "2" });

        // 64 unacknowledged chunks fill only client 0's output window.
        for (let index = 0; index < 63; index++) {
          const event = output("before-stall-" + index);
          yield* publish(event);
          assert.deepEqual(yield* takeChunk(stalled), [event]);
          assert.deepEqual(yield* takeChunk(healthy), [event]);
          yield* write(1, { _tag: "Ack", requestId: "2" });
        }
        assert.equal(publisher.listeners.size, 2);
        for (let index = 0; index < 100; index++) {
          const event = output(index + ":" + "界".repeat(1365));
          yield* publish(event);
          assert.deepEqual(yield* takeChunk(healthy), [event]);
          yield* write(1, { _tag: "Ack", requestId: "2" });
          if (index === 31) assert.equal(publisher.listeners.size, 2);
        }
        assert.equal(yield* Queue.size(stalled), 0);
        assert.equal(publisher.listeners.size, 1);

        yield* write(0, { _tag: "Ack", requestId: "1" });
        assert.deepEqual(yield* takeChunk(stalled), [snapshot("fresh history")]);
        assert.equal(publisher.listeners.size, 2);
        for (let index = 0; index < 63; index++) {
          yield* write(0, { _tag: "Ack", requestId: "1" });
        }
        const after = output("unique output after recovery");
        yield* publish(after);
        assert.deepEqual(yield* takeChunk(healthy), [after]);
        assert.deepEqual(yield* takeChunk(stalled), [after]);
        assert.equal(yield* Queue.size(stalled), 0);
      }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it.effect("emits idle output immediately and coalesces a burst until a fixed deadline", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);

      yield* TestClock.adjust("10 millis");
      yield* publisher.publish(output("a"));
      assert.deepEqual(yield* pull, [output("a")]);

      yield* publisher.publish(output("b"));
      const burst = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 millis");
      assert.isUndefined(burst.pollUnsafe());
      // Arrivals inside the window never push the deadline back.
      yield* publisher.publish(output("c"));
      yield* publisher.publish(output("d"));
      yield* TestClock.adjust("5 millis");
      assert.deepEqual(yield* Fiber.join(burst), [output("bcd")]);
    }).pipe(Effect.scoped),
  );

  it.effect("coalesces consecutive output with latest sequence and preserves barriers", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);

      yield* publisher.publish(output("foo", 2));
      yield* publisher.publish(output("bar", 3));
      const activity: TerminalAttachStreamEvent = {
        type: "activity",
        threadId: "thread-1",
        terminalId: "default",
        sequence: 4,
        hasRunningSubprocess: true,
        label: "node",
      };
      yield* publisher.publish(activity);
      yield* publisher.publish(output("baz", 5));
      yield* publisher.publish(output("qux", 6));
      yield* publisher.publish({
        type: "output",
        threadId: "thread-1",
        terminalId: "term-2",
        data: "other",
        sequence: 7,
      });

      assert.deepEqual(yield* pull, [
        output("foobar", 3),
        activity,
        output("bazqux", 6),
        {
          type: "output",
          threadId: "thread-1",
          terminalId: "term-2",
          data: "other",
          sequence: 7,
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("flushes pending output early, in order, when a lifecycle event arrives", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);

      yield* publisher.publish(output("last words"));
      const waiting = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(waiting.pollUnsafe());
      const closed: TerminalAttachStreamEvent = {
        type: "closed",
        threadId: "thread-1",
        terminalId: "default",
      };
      yield* publisher.publish(closed);
      assert.deepEqual(yield* Fiber.join(waiting), [output("last words"), closed]);
    }).pipe(Effect.scoped),
  );

  it.effect("flushes full batches early and caps each at the output window in UTF-8 bytes", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);
      // 1,024 code units but 3 KiB of UTF-8.
      const data = "界".repeat(1024);
      for (let index = 0; index < 1024; index++) yield* publisher.publish(output(data));

      // Twenty 3 KiB events fill a 64 KiB batch and coalesce into one output event per batch.
      let deliveredChars = 0;
      let batches = 0;
      while (deliveredChars < 1020 * data.length) {
        const batch = yield* pull;
        assert.lengthOf(batch, 1);
        const event = batch[0]!;
        assert.equal(event.type, "output");
        if (event.type !== "output") throw new Error("Expected output event");
        assert.isAtMost(Buffer.byteLength(event.data), 64 * 1024);
        deliveredChars += event.data.length;
        batches += 1;
      }
      assert.equal(batches, 51);
      assert.equal(deliveredChars, 1020 * data.length);
      const tail = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(tail.pollUnsafe());
      yield* TestClock.adjust("10 millis");
      assert.deepEqual(yield* Fiber.join(tail), [output(data.repeat(4))]);
    }),
  );

  it.effect("charges snapshot history but never overflows on one snapshot", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const history = "界".repeat(16 * 1024);
      const events = terminalOutputStream(attach(publisher, history), undefined, 32 * 1024);
      const pull = yield* Stream.toPull(events);
      // A snapshot larger than the budget is still delivered.
      assert.deepEqual(yield* pull, [snapshot(history)]);
      assert.equal(publisher.listeners.size, 1);

      // Queued snapshots count their history: a second one overflows.
      yield* publisher.publish(snapshot(history));
      assert.equal(publisher.listeners.size, 1);
      yield* publisher.publish(snapshot(history));
      assert.equal(publisher.listeners.size, 0);
    }),
  );
});
