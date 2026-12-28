import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeZlib from "node:zlib";

import { tiffToPng } from "./TiffPng.ts";

const tag = (id: number, type: 3 | 4, value: number) => {
  const entry = Buffer.alloc(12);
  entry.writeUInt16LE(id, 0);
  entry.writeUInt16LE(type, 2);
  entry.writeUInt32LE(1, 4);
  entry.writeUInt32LE(value, 8);
  return entry;
};

/** A 2x1 gray picture, uncompressed, whose header claims `width`. */
const tiff = (width: number) => {
  const entries = [
    tag(256, 4, width),
    tag(257, 4, 1),
    tag(258, 3, 8),
    tag(259, 3, 1),
    tag(262, 3, 1),
    tag(273, 4, 8),
    tag(279, 4, 2),
  ];
  const head = Buffer.from([0x49, 0x49, 42, 0, 10, 0, 0, 0, 7, 200, entries.length, 0]);
  return new Uint8Array(Buffer.concat([head, ...entries, Buffer.alloc(4)]));
};

it.effect("converts a TIFF to PNG and survives one that lies about its size", () =>
  Effect.gen(function* () {
    const png = Buffer.from((yield* tiffToPng(Effect.succeed(tiff(2))))!);
    expect(png.readUInt32BE(16)).toBe(2);
    const data = png.subarray(41, 41 + png.readUInt32BE(33));
    expect([...NodeZlib.inflateSync(data)]).toEqual([0, 7, 7, 7, 200, 200, 200]);
    expect(yield* tiffToPng(Effect.succeed(tiff(16_000)))).toBeNull();
  }),
);
