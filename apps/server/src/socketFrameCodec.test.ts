import { assert, describe, it } from "@effect/vitest";
import {
  decodeSocketFrames,
  encodeSocketUploads,
  loadUploadDeflate,
  SOCKET_UPLOAD_MAX_BYTES,
  type SocketFrameCodec,
  socketFrameCodecAccepted,
} from "@t3tools/shared/socketFrameCodec";
import {
  joinSocketFrameParts,
  SOCKET_FRAME_PART_BYTES,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { nodeSocketFrameDecoders } from "../testkit/SocketFrameDecoders.ts";
import {
  decodeSocketUploads,
  encodeSocketFrames,
  offersPerMessageDeflate,
  selectSocketFrameCodec,
} from "./socketFrameCodec.ts";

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
    const { pull } = yield* joinSocketFrameParts(decodeSocketFrames(wire, nodeSocketFrameDecoders))
      .reader;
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
  it.effect.each(["zstd", "deflate"] as const)(
    "%s frames split into parts decode back to the messages, one bounded frame per part",
    (codec) =>
      Effect.gen(function* () {
        const { socket, written } = makeSink();
        const writer = yield* splitLargeSocketFrames(encodeSocketFrames(socket, codec)).writer;
        const large = JSON.stringify({ text: noisyText(5 * SOCKET_FRAME_PART_BYTES) });
        const small = '{"_tag":"Pong"}x';
        // Concurrent writers must not interleave inside the shared context.
        yield* Effect.all(
          [writer.write(small), writer.write(large), writer.writeAll([small, large])],
          { concurrency: "unbounded" },
        );

        assert.strictEqual(written[0], socketFrameCodecAccepted(codec));
        const frames = written.slice(1);
        assert.isTrue(frames.every((frame) => frame instanceof Uint8Array));
        const largest = Math.max(...frames.map((frame) => (frame as Uint8Array).byteLength));
        assert.isAtMost(largest, SOCKET_FRAME_PART_BYTES + 32);
        const parts = Math.ceil(Buffer.byteLength(large) / SOCKET_FRAME_PART_BYTES);
        assert.strictEqual(frames.length, 2 * (1 + parts));
        assert.deepStrictEqual(yield* readBack(written), [small, large, small, large]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps uploads in order when an interrupted batch races another write", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { socket, written } = makeSink((chunk) =>
        chunk instanceof Uint8Array
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      const deflate = yield* loadUploadDeflate;
      assert.isDefined(deflate);
      let stripped = false;
      const writer = yield* encodeSocketUploads(socket, deflate, () => stripped).writer;
      const request = JSON.stringify({ method: "subscribeThread", value: noisyText(540) });
      const large = "€".repeat(Math.ceil(SOCKET_UPLOAD_MAX_BYTES / 3));
      yield* writer.write(request);
      stripped = true;
      const batch = yield* writer.writeAll([request, "x", large]).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const next = yield* writer.write(request).pipe(Effect.forkChild({ startImmediately: true }));
      const stop = yield* Fiber.interrupt(batch).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(stop);
      yield* Fiber.join(next);
      assert.strictEqual(written[0], request);
      assert.instanceOf(written[1], Uint8Array);
      assert.strictEqual(written[2], "x");
      assert.strictEqual(written[3], large);
      assert.isBelow((written[4] as Uint8Array).byteLength, 32);
      const source = Socket.make({
        reader: Effect.succeed({
          upgrade: () => Effect.void,
          pull: Effect.succeed(written as [string, Uint8Array, string, string, Uint8Array]),
        }),
        writer: Effect.never,
      });
      const reader = yield* decodeSocketUploads(source).reader;
      assert.deepStrictEqual(yield* reader.pull, [request, request, "x", large, request]);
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
      const writer = yield* encodeSocketFrames(failing.socket, "zstd").writer.pipe(
        Scope.provide(scope),
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(writer.write("first"))));
      // A write in flight when the socket closes settles either way.
      const inFlight = yield* Effect.forkChild(Effect.exit(writer.write("second")));
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(inFlight);
      const late = yield* Effect.flip(writer.write("third"));
      assert.strictEqual(late.reason._tag, "SocketWriteError");
      assert.include(String(late.reason.cause), "ERR_STREAM_DESTROYED");
    }),
  );

  it("picks zstd when offered and deflate only where the extension was not offered", () => {
    const pick = (offered: ReadonlyArray<SocketFrameCodec>, extensions: string | undefined) =>
      selectSocketFrameCodec({ offered, extensionOffered: offersPerMessageDeflate(extensions) });
    const browser = "permessage-deflate; client_max_window_bits";
    assert.strictEqual(pick([], browser), undefined);
    assert.strictEqual(pick(["zstd"], browser), "zstd");
    assert.strictEqual(pick(["zstd", "deflate"], undefined), "zstd");
    assert.strictEqual(pick(["deflate"], browser), undefined);
    assert.strictEqual(pick(["deflate"], "x-webkit-deflate-frame"), "deflate");
    assert.strictEqual(pick(["deflate"], undefined), "deflate");
  });
});
