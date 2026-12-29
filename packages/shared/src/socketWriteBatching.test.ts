import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";

import { batchSocketWrites, combineJsonMessages } from "./socketWriteBatching.ts";

describe("combineJsonMessages", () => {
  const large = `{"a":"${"x".repeat(16 * 1024)}"}`;
  const close = new Socket.CloseEvent(1000);
  const bytes = new Uint8Array([1]);

  it.each([
    { name: "leaves a lone message as it was", chunks: ['{"a":1}'], frames: ['{"a":1}'] },
    {
      name: "joins messages in order",
      chunks: ['{"a":1}', '{"b":2}'],
      frames: ['[{"a":1},{"b":2}]'],
    },
    {
      name: "does not make a small message wait for a large one behind it",
      chunks: ['{"a":1}', large, '{"b":2}'],
      frames: ['{"a":1}', `[${large},{"b":2}]`],
    },
    {
      name: "keeps other frames whole and in place",
      chunks: ['{"a":1}', bytes, '{"b":2}', close],
      frames: ['{"a":1}', bytes, '{"b":2}', close],
    },
  ])("$name", ({ chunks, frames }) => {
    assert.deepStrictEqual(combineJsonMessages(chunks), frames);
  });
});

describe("batchSocketWrites", () => {
  it.effect("sends what was written while it gathered as one frame, then reports failures", () =>
    Effect.gen(function* () {
      const written = yield* Queue.unbounded<unknown>();
      const gathered = yield* Deferred.make<void>();
      const broken = yield* Deferred.make<void>();
      const failure = new Socket.SocketError({
        reason: new Socket.SocketWriteError({ cause: "gone" }),
      });
      let fails = false;
      const write = (chunk: unknown) =>
        fails
          ? Deferred.succeed(broken, undefined).pipe(Effect.andThen(Effect.fail(failure)))
          : Effect.asVoid(Queue.offer(written, chunk));
      const writer = yield* batchSocketWrites(
        Socket.make({
          reader: Effect.never,
          writer: Effect.succeed({ write, writeAll: (chunks) => write(chunks) }),
        }),
        Deferred.await(gathered),
      ).writer;

      yield* writer.write('{"a":1}');
      yield* writer.write('{"b":2}');
      assert.strictEqual(yield* Queue.size(written), 0);
      yield* Deferred.succeed(gathered, undefined);
      assert.strictEqual(yield* Queue.take(written), '[{"a":1},{"b":2}]');

      fails = true;
      yield* writer.write('{"c":3}');
      yield* Deferred.await(broken);
      yield* Effect.yieldNow;
      assert.strictEqual(yield* Effect.flip(writer.write('{"d":4}')), failure);
    }).pipe(Effect.scoped),
  );
});
