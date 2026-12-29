import { assert, describe, it } from "@effect/vitest";
import { joinSocketFrameParts, splitLargeSocketFrames } from "@t3tools/shared/socketFrameParts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import { deflateSocketFrames } from "./socketDeflate.ts";

function loopback() {
  const wire: Array<string | Uint8Array> = [];
  let stallFirstWrite = true;
  const socket = Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Effect.sync(() => {
        const batch = wire.splice(0);
        if (!Arr.isArrayNonEmpty(batch)) throw new Error("Expected a frame.");
        return batch;
      }),
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.gen(function* () {
          if (stallFirstWrite) {
            stallFirstWrite = false;
            for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
          }
          if (!Socket.isCloseEvent(chunk)) wire.push(chunk);
        }),
      writeAll: (chunks) => Effect.sync(() => void wire.push(...chunks)),
    }),
  });
  return { socket, wire };
}

describe("deflateSocketFrames", () => {
  it.effect("gives the client every frame back in order from far fewer bytes", () =>
    Effect.gen(function* () {
      const { socket, wire } = loopback();
      const event = (index: number) =>
        `{"_tag":"Chunk","requestId":"${index % 7}","text":"${"héllo 😀 ".repeat(index % 40)}${Math.sin(index)}"}`;
      const frames = [
        ...Arr.makeBy(500, event),
        `["${Arr.makeBy(3_000, event).join("\u{feff}")}"]`,
        "{}",
      ];
      const writer = yield* splitLargeSocketFrames(deflateSocketFrames(socket)).writer;
      yield* Effect.forEach(frames, (frame) => writer.write(frame));
      const wireBytes = wire.reduce((total, frame) => total + frame.length, 0);
      assert.isBelow(wireBytes, Buffer.byteLength(frames.join("")) / 8);

      const reader = yield* joinSocketFrameParts(socket, "deflate").reader;
      const received = yield* reader.pull;
      assert.deepStrictEqual(
        received.filter((frame) => frame !== '{"_tag":"Pong"}'),
        frames,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps two streams in order when the first write is slow", () =>
    Effect.gen(function* () {
      const { socket } = loopback();
      const writer = yield* deflateSocketFrames(socket).writer;
      const frames = Arr.make("please keep the old file now", "please drop the new view now");
      yield* Effect.forEach(frames, writer.write, { concurrency: "unbounded", discard: true });
      const reader = yield* joinSocketFrameParts(socket, "deflate").reader;
      assert.deepStrictEqual(yield* reader.pull, frames);
    }).pipe(Effect.scoped),
  );
});
