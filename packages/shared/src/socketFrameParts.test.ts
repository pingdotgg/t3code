import { describe, expect, it } from "@effect/vitest";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import {
  joinSocketFrameParts,
  MAX_SOCKET_ACK_WINDOW,
  parseSocketAckWindow,
  SOCKET_FRAME_PART_BYTES,
  splitLargeSocketFrames,
  splitSocketFrame,
} from "./socketFrameParts.ts";

const makeChunkSocket = (chunks: ReadonlyArray<Arr.NonEmptyReadonlyArray<string | Uint8Array>>) => {
  let index = 0;
  const written: Array<string | Uint8Array | Socket.CloseEvent> = [];
  const socket = Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Effect.suspend(() => {
        const next = chunks[index++];
        return next
          ? Effect.succeed(next)
          : Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({ code: 1000 }),
              }),
            );
      }),
    }),
    writer: Effect.succeed({
      write: (chunk) => Effect.sync(() => void written.push(chunk)),
      writeAll: (batch) => Effect.sync(() => void written.push(...batch)),
    }),
  });
  return { socket, written };
};

describe("socketFrameParts", () => {
  it("keeps liveness-safe 48 KiB part cap and splits larger multi-byte frames cleanly", () => {
    expect(SOCKET_FRAME_PART_BYTES).toBe(48 * 1024);

    const medium = "a".repeat(SOCKET_FRAME_PART_BYTES - 1);
    expect(splitSocketFrame(medium)).toEqual([medium]);

    const large = "é€😀x".repeat(16 * 1024);
    const parts = splitSocketFrame(large);
    expect(parts.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const part of parts) {
      const encoded = encoder.encode(part);
      expect(encoded.length).toBeLessThanOrEqual(SOCKET_FRAME_PART_BYTES);
      expect(decoder.decode(encoded)).toBe(part);
    }
    const rejoined = parts.map((part, i) => (i < parts.length - 1 ? part.slice(1) : part)).join("");
    expect(rejoined).toBe(large);
  });

  it("fills every part when ASCII runs border multi-byte text", () => {
    const payload = SOCKET_FRAME_PART_BYTES - 1;
    const encoder = new TextEncoder();
    for (const frame of [
      "a".repeat(payload * 2 + 10) + "é€😀".repeat(20 * 1024),
      "a".repeat(payload * 2) + "é€😀".repeat(20 * 1024),
      "é€😀" + "a".repeat(payload * 2) + "é€😀".repeat(20 * 1024) + "a".repeat(payload),
      "é" + "ab€cdefghijklmnopqrstuv😀xyz".repeat(6 * 1024),
    ]) {
      const parts = splitSocketFrame(frame);
      for (const part of parts.slice(0, -1)) {
        const size = encoder.encode(part).length;
        expect(size).toBeLessThanOrEqual(SOCKET_FRAME_PART_BYTES);
        expect(size).toBeGreaterThan(SOCKET_FRAME_PART_BYTES - 4);
      }
      const rejoined = parts.map((part, i) => (i < parts.length - 1 ? part.slice(1) : part));
      expect(rejoined.join("")).toBe(frame);
    }
  });

  it.effect(
    "reassembles default 48 KiB, larger, and mixed part sizes while passing binary through",
    () =>
      Effect.gen(function* () {
        const large = "é€😀x".repeat(16 * 1024);
        const defaultParts = splitSocketFrame(large);
        const largerParts = splitSocketFrame(large, 96 * 1024);
        const prefix = large.slice(0, 60 * 1024);
        const prefixParts = splitSocketFrame(prefix, 24 * 1024);
        expect(prefixParts.length).toBeGreaterThan(1);
        const lastPrefixPart = prefixParts[prefixParts.length - 1] ?? "";
        const mixedParts = [
          prefixParts[0],
          ...prefixParts.slice(1, -1),
          `\u001e${lastPrefixPart}`,
          large.slice(60 * 1024),
        ] as const;
        const binary = new Uint8Array([1, 2, 3, 4]);

        const { socket, written } = makeChunkSocket([
          defaultParts,
          largerParts,
          mixedParts,
          [binary],
        ]);

        const writerSocket = splitLargeSocketFrames(socket);
        const writer = yield* writerSocket.writer;
        yield* writer.write(large);
        yield* writer.write(binary);
        expect(written).toEqual([...defaultParts, binary]);

        const readerSocket = joinSocketFrameParts(socket);
        const reader = yield* readerSocket.reader;
        const firstBatch = yield* reader.pull;
        const secondBatch = yield* reader.pull;
        const thirdBatch = yield* reader.pull;
        const fourthBatch = yield* reader.pull;

        expect(firstBatch.slice(0, -1)).toEqual(
          Array.from({ length: defaultParts.length - 1 }, () => '{"_tag":"Pong"}'),
        );
        expect(firstBatch.at(-1)).toBe(large);
        expect(secondBatch.slice(0, -1)).toEqual(
          Array.from({ length: largerParts.length - 1 }, () => '{"_tag":"Pong"}'),
        );
        expect(secondBatch.at(-1)).toBe(large);
        expect(thirdBatch.at(-1)).toBe(large);
        expect(fourthBatch).toEqual([binary]);
      }).pipe(Effect.scoped),
  );

  it("parses and clamps ackWindow query values safely", () => {
    expect(parseSocketAckWindow(null)).toBe(1);
    expect(parseSocketAckWindow(undefined)).toBe(1);
    expect(parseSocketAckWindow("")).toBe(1);
    expect(parseSocketAckWindow("0")).toBe(1);
    expect(parseSocketAckWindow("-4")).toBe(1);
    expect(parseSocketAckWindow("abc")).toBe(1);
    expect(parseSocketAckWindow("4abc")).toBe(1);
    expect(parseSocketAckWindow("1")).toBe(1);
    expect(parseSocketAckWindow("2")).toBe(2);
    expect(parseSocketAckWindow("4")).toBe(4);
    expect(parseSocketAckWindow("99")).toBe(MAX_SOCKET_ACK_WINDOW);
  });
});
