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
  utf8ByteLength,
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
  it("keeps frames up to SOCKET_FRAME_PART_BYTES unsplit and splits larger multi-byte frames cleanly", () => {
    const medium = "a".repeat(160 * 1024);
    expect(splitSocketFrame(medium)).toEqual([medium]);

    const large = "é€😀x".repeat(26 * 1024);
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

  it.effect(
    "reassembles new, legacy 48 KiB, and mixed part sizes while passing binary through",
    () =>
      Effect.gen(function* () {
        const large = "é€😀x".repeat(26 * 1024);
        const newParts = splitSocketFrame(large);
        const legacyParts = splitSocketFrame(large, 48 * 1024);
        const prefix = large.slice(0, 60 * 1024);
        const prefixParts = splitSocketFrame(prefix, 48 * 1024);
        expect(prefixParts.length).toBeGreaterThan(1);
        const lastPrefixPart = prefixParts[prefixParts.length - 1] ?? "";
        const mixedParts = [
          prefixParts[0],
          ...prefixParts.slice(1, -1),
          `\u001e${lastPrefixPart}`,
          large.slice(60 * 1024),
        ] as const;
        const binary = new Uint8Array([1, 2, 3, 4]);

        const { socket, written } = makeChunkSocket([newParts, legacyParts, mixedParts, [binary]]);

        const writerSocket = splitLargeSocketFrames(socket);
        const writer = yield* writerSocket.writer;
        yield* writer.write(large);
        yield* writer.write(binary);
        expect(written).toEqual([...newParts, binary]);

        const readerSocket = joinSocketFrameParts(socket);
        const reader = yield* readerSocket.reader;
        const firstBatch = yield* reader.pull;
        const secondBatch = yield* reader.pull;
        const thirdBatch = yield* reader.pull;
        const fourthBatch = yield* reader.pull;

        expect(firstBatch.slice(0, -1)).toEqual(
          Array.from({ length: newParts.length - 1 }, () => '{"_tag":"Pong"}'),
        );
        expect(firstBatch.at(-1)).toBe(large);
        expect(secondBatch.slice(0, -1)).toEqual(
          Array.from({ length: legacyParts.length - 1 }, () => '{"_tag":"Pong"}'),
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

  it("measures UTF-8 byte lengths matching TextEncoder", () => {
    const encoder = new TextEncoder();
    for (const sample of [
      "",
      "ascii-123",
      "café",
      "界",
      "😀",
      "\ud800",
      "\ud800界",
      "\udc00a",
      "é€😀x".repeat(64),
    ]) {
      expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).length);
    }
  });
});
