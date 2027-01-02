import { assert, describe, it } from "@effect/vitest";
import { decodeSocketFrames, SOCKET_ZSTD_ACCEPTED } from "@t3tools/shared/socketFrameCodec";
import {
  joinSocketFrameParts,
  SOCKET_FRAME_PART_BYTES,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { openNodeZstdDecoder } from "../testkit/SocketFrameDecoders.ts";
import { encodeSocketFrames } from "./socketFrameCodec.ts";

type Written = string | Uint8Array | Socket.CloseEvent;

const makeSink = (onWrite?: (chunk: Written) => Effect.Effect<void, Socket.SocketError>) => {
  const written: Array<Written> = [];
  const write = (chunk: Written) =>
    Effect.suspend(() => {
      written.push(chunk);
      return onWrite?.(chunk) ?? Effect.void;
    });
  const socket = Socket.make({
    reader: Effect.never,
    writer: Effect.succeed({
      write,
      writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
    }),
  });
  return { socket, written };
};

/** What a client reads back from the frames a server wrote. */
const readBack = (written: ReadonlyArray<Written>) =>
  Effect.gen(function* () {
    let index = 0;
    const wire = Socket.make({
      reader: Effect.succeed({
        upgrade: () => Effect.void,
        pull: Effect.suspend(() => {
          const next = written[index++];
          return next === undefined || Socket.isCloseEvent(next)
            ? Effect.fail(
                new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }),
              )
            : Effect.succeed([next] as const);
        }),
      }),
      writer: Effect.never,
    });
    const { pull } = yield* joinSocketFrameParts(
      decodeSocketFrames(wire, openNodeZstdDecoder, () => undefined),
    ).reader;
    const frames: Array<string | Uint8Array> = [];
    yield* Effect.forever(Effect.map(pull, (batch) => void frames.push(...batch))).pipe(
      Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
    );
    return frames.filter((frame) => frame !== '{"_tag":"Pong"}');
  });

// Printable ASCII with enough entropy that a part barely compresses, plus multi-byte text.
const noisyText = (length: number) => {
  let state = 0x2545f491;
  let text = "";
  while (text.length < length) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    text += state % 97 === 0 ? "é€😀" : String.fromCharCode(0x20 + ((state >>> 8) % 95));
  }
  return text;
};

describe("socketFrameCodec", () => {
  it.effect("frames split into parts decode back to the messages, one bounded frame per part", () =>
    Effect.gen(function* () {
      const { socket, written } = makeSink();
      const writer = yield* splitLargeSocketFrames(encodeSocketFrames(socket)).writer;
      const large = JSON.stringify({ text: noisyText(5 * SOCKET_FRAME_PART_BYTES) });
      const small = '{"_tag":"Pong"}x';
      // All frames share one context, which concurrent writers must not interleave.
      yield* Effect.all(
        [writer.write(small), writer.write(large), writer.writeAll([small, large])],
        { concurrency: "unbounded" },
      );

      assert.strictEqual(written[0], SOCKET_ZSTD_ACCEPTED);
      const frames = written.slice(1);
      assert.isTrue(frames.every((frame) => frame instanceof Uint8Array));
      const largest = Math.max(...frames.map((frame) => (frame as Uint8Array).byteLength));
      assert.isAtMost(largest, SOCKET_FRAME_PART_BYTES + 32);
      const parts = Math.ceil(Buffer.byteLength(large) / SOCKET_FRAME_PART_BYTES);
      assert.strictEqual(frames.length, 2 * (1 + parts));
      assert.deepStrictEqual(yield* readBack(written), [small, large, small, large]);
    }).pipe(Effect.scoped),
  );

  it.effect("a full part is sent in the same turn, so a busy server cannot queue frames", () =>
    Effect.gen(function* () {
      const { socket, written } = makeSink();
      const writer = yield* encodeSocketFrames(socket).writer;
      const part = noisyText(SOCKET_FRAME_PART_BYTES / 2);
      yield* Effect.forkChild(writer.writeAll([part, part]), { startImmediately: true });
      assert.strictEqual(written.length, 3);
      assert.deepStrictEqual(yield* readBack(written), [part, part]);
    }).pipe(Effect.scoped),
  );

  it.effect("a client that stops reading blocks no interrupt, and the stream stays decodable", () =>
    Effect.gen(function* () {
      let stalled = true;
      const { socket, written } = makeSink((chunk) =>
        stalled && typeof chunk !== "string" ? Effect.never : Effect.void,
      );
      const writer = yield* encodeSocketFrames(socket).writer;
      const large = noisyText(SOCKET_FRAME_PART_BYTES / 2);
      const sending = yield* Effect.forkChild(writer.writeAll([large, "never sent"]), {
        startImmediately: true,
      });
      const queued = yield* Effect.forkChild(writer.write("never sent"), {
        startImmediately: true,
      });
      // The large frame entered the context, so it has to reach the socket all the same.
      yield* Fiber.interruptAll([queued, sending]);
      stalled = false;
      yield* writer.write("after");
      assert.deepStrictEqual(yield* readBack(written), [large, "after"]);
    }).pipe(Effect.scoped),
  );

  it.effect("frees the context with the socket and fails later writes instead of hanging", () =>
    Effect.gen(function* () {
      const failing = makeSink((chunk) =>
        typeof chunk === "string"
          ? Effect.void
          : Effect.fail(
              new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause: "closed" }) }),
            ),
      );
      const scope = yield* Scope.make();
      const writer = yield* encodeSocketFrames(failing.socket).writer.pipe(Scope.provide(scope));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(writer.write("first"))));
      // A write in flight when the socket closes settles either way.
      const inFlight = yield* Effect.forkChild(Effect.exit(writer.write("second")));
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(inFlight);
      const late = yield* Effect.flip(writer.write("third"));
      assert.strictEqual(late.reason._tag, "SocketWriteError");
      assert.include(String(late.reason.cause), "zstd stream closed");
    }),
  );
});
