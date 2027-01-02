import { assert, describe, it } from "@effect/vitest";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { decodeSocketFrames, SOCKET_ZSTD_ACCEPTED } from "./socketFrameCodec.ts";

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

// Stands in for zstd: a frame's bytes are its text, and a leading zero byte is corruption.
const setup = (batches: ReadonlyArray<Batch>) => {
  const state = { opened: 0, closed: 0, failed: 0 };
  const socket = decodeSocketFrames(
    makeWire(batches),
    async () => {
      state.opened += 1;
      return {
        decode: (frame) => {
          if (frame[0] === 0) throw new Error("corrupt");
          return new TextDecoder().decode(frame);
        },
        close: () => void (state.closed += 1),
      };
    },
    () => void (state.failed += 1),
  );
  return { state, socket };
};

const bytes = (text: string) => new TextEncoder().encode(text);

describe("decodeSocketFrames", () => {
  it.effect("passes text through from a server that ignored the offer", () =>
    Effect.gen(function* () {
      const batch: Batch = ['{"_tag":"Pong"}', "\u001epart"];
      const { state, socket } = setup([batch]);
      const { pull } = yield* socket.reader;
      assert.deepStrictEqual(yield* pull, batch);
      assert.strictEqual(state.opened, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("decodes the frames after the notice and closes the decoder with the socket", () =>
    Effect.gen(function* () {
      const { state, socket } = setup([[SOCKET_ZSTD_ACCEPTED], [bytes("one"), bytes("two")]]);
      const scope = yield* Scope.make();
      const { pull } = yield* Scope.provide(socket.reader, scope);
      // The notice is not a message, so the pull it arrives in waits for the next frames.
      assert.deepStrictEqual(yield* pull, ["one", "two"]);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(state, { opened: 1, closed: 1, failed: 0 });
    }),
  );

  it.effect("fails the socket for good on a corrupt frame", () =>
    Effect.gen(function* () {
      const { state, socket } = setup([
        [SOCKET_ZSTD_ACCEPTED, bytes("one")],
        [bytes("two"), new Uint8Array([0])],
        [bytes("three")],
      ]);
      const { pull } = yield* socket.reader;
      assert.deepStrictEqual(yield* pull, ["one"]);
      const first = yield* Effect.flip(pull);
      assert.strictEqual(first.reason._tag, "SocketReadError");
      // The frames after a lost one cannot be decoded, so they are never pulled.
      assert.strictEqual(yield* Effect.flip(pull), first);
      assert.strictEqual(state.failed, 1);
    }).pipe(Effect.scoped),
  );
});
