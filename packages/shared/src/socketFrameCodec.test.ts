import { assert, describe, it } from "@effect/vitest";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import {
  decodeSocketFrames,
  parseSocketFrameCodecs,
  type SocketFrameCodec,
  socketFrameCodecAccepted,
} from "./socketFrameCodec.ts";

type Batch = Arr.NonEmptyReadonlyArray<string | Uint8Array>;

const makeWire = (batches: ReadonlyArray<Batch>) => {
  let index = 0;
  return Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Effect.suspend(() => {
        const next = batches[index++];
        return next
          ? Effect.succeed(next)
          : Effect.fail(
              new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }),
            );
      }),
    }),
    writer: Effect.never,
  });
};

// Stands in for a codec: a frame's bytes are its text, and a leading zero byte is corruption.
const makeDecoders = () => {
  const state = { opened: 0, closed: 0, failed: [] as Array<SocketFrameCodec> };
  const decoder = () => {
    state.opened += 1;
    return {
      decode: (frame: Uint8Array) => {
        if (frame[0] === 0) throw new Error("corrupt");
        return new TextDecoder().decode(frame);
      },
      close: () => void (state.closed += 1),
    };
  };
  return {
    state,
    decoders: { zstd: decoder },
    onDecodeError: state.failed.push.bind(state.failed),
  };
};

const bytes = (text: string) => new TextEncoder().encode(text);

describe("socketFrameCodec", () => {
  it("reads the codecs a client offered and ignores the ones it does not know", () => {
    assert.deepStrictEqual(parseSocketFrameCodecs(null), []);
    assert.deepStrictEqual(parseSocketFrameCodecs("1"), []);
    assert.deepStrictEqual(parseSocketFrameCodecs("zstd,brotli,deflate,zstd"), ["zstd", "deflate"]);
  });

  it.effect("passes text through from a server that ignored the offer", () =>
    Effect.gen(function* () {
      const { state, decoders } = makeDecoders();
      const batch: Batch = ['{"_tag":"Pong"}', "\u001epart"];
      const { pull } = yield* decodeSocketFrames(makeWire([batch]), decoders).reader;
      assert.strictEqual(yield* pull, batch);
      assert.strictEqual(state.opened, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("decodes the binary frames of the accepted codec and closes its decoder", () =>
    Effect.gen(function* () {
      const { state, decoders } = makeDecoders();
      const scope = yield* Scope.make();
      const { pull } = yield* decodeSocketFrames(
        makeWire([[socketFrameCodecAccepted("zstd")], [bytes("one"), bytes("two")]]),
        decoders,
      ).reader.pipe(Scope.provide(scope));
      // The notice is not a message, so the pull it arrives in waits for the next frames.
      assert.deepStrictEqual(yield* pull, ["one", "two"]);
      assert.deepStrictEqual(state, { opened: 1, closed: 0, failed: [] });
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(state.closed, 1);
    }),
  );

  it.effect("can be closed while a frame that ends short of its message is decoding", () =>
    Effect.gen(function* () {
      const { state, decoders, onDecodeError } = makeDecoders();
      const stalled = () => ({ ...decoders.zstd(), decode: () => new Promise<string>(() => {}) });
      const { pull } = yield* decodeSocketFrames(
        makeWire([[socketFrameCodecAccepted("zstd"), bytes("one")]]),
        { zstd: stalled },
        { onDecodeError },
      ).reader;
      const pulling = yield* Effect.forkChild(pull);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(pulling);
      assert.deepStrictEqual(state, { opened: 1, closed: 1, failed: ["zstd"] });
      assert.strictEqual((yield* Effect.flip(pull)).reason._tag, "SocketReadError");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      name: "a corrupt frame",
      batches: [
        [socketFrameCodecAccepted("zstd"), bytes("one")],
        [bytes("two"), new Uint8Array([0])],
        [bytes("three")],
      ],
      failed: ["zstd"],
    },
    {
      name: "a binary frame no codec was accepted for",
      batches: [["text"], [bytes("one")], [bytes("two")]],
      failed: [],
    },
    {
      name: "a codec the client did not offer",
      batches: [["text"], [socketFrameCodecAccepted("deflate")], [bytes("two")]],
      failed: [],
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly batches: ReadonlyArray<Batch>;
    readonly failed: ReadonlyArray<SocketFrameCodec>;
  }>)("fails the socket for good on $name, delivering none of its batch", ({ batches, failed }) =>
    Effect.gen(function* () {
      const { state, decoders, onDecodeError } = makeDecoders();
      const { pull } = yield* decodeSocketFrames(makeWire(batches), decoders, { onDecodeError })
        .reader;
      assert.strictEqual((yield* pull).length, 1);
      const first = yield* Effect.flip(pull);
      assert.strictEqual(first.reason._tag, "SocketReadError");
      // The frames after a lost one cannot be decoded, so they are never pulled.
      assert.strictEqual(yield* Effect.flip(pull), first);
      assert.deepStrictEqual(state.failed, failed);
    }).pipe(Effect.scoped),
  );
});
