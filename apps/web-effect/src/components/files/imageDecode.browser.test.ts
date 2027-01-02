import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decodeImagePreview } from "./imageDecode.ts";

/** A one-column 8-bit grey TIFF, one row per strip, whose RowsPerStrip says `rowsPerStrip`. */
const stripPerRowTiff = (rows: number, rowsPerStrip: number) => {
  const pixels = 122 + rows * 8;
  const bytes = new ArrayBuffer(pixels + rows);
  const view = new DataView(bytes);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  const tags = [
    [256, 3, 1, 1],
    [257, 3, 1, rows],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 1],
    [273, 4, rows, 122],
    [277, 3, 1, 1],
    [278, 3, 1, rowsPerStrip],
    [279, 4, rows, 122 + rows * 4],
  ] as const;
  view.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, count, value], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag, true);
    view.setUint16(entry + 2, type, true);
    view.setUint32(entry + 4, count, true);
    if (type === 3) view.setUint16(entry + 8, value, true);
    else view.setUint32(entry + 8, value, true);
  });
  for (let row = 0; row < rows; row++) {
    view.setUint32(122 + row * 4, pixels + row, true);
    view.setUint32(122 + (rows + row) * 4, 1, true);
  }
  return new Blob([bytes]);
};

const decoded = (blob: Blob) =>
  Effect.acquireUseRelease(
    Effect.sync(() => URL.createObjectURL(blob)),
    (src) => Effect.result(decodeImagePreview(src, false)),
    (src) => Effect.sync(() => URL.revokeObjectURL(src)),
  );

// libtiff's default 8 KB strips hold one row of a 4K RGB image, so strips track height.
it.effect(
  "decodes a TIFF with one strip per row and rejects strips beyond its rows, as apps/web (#52074)",
  () =>
    Effect.gen(function* () {
      const rows = 2049;
      const image = yield* decoded(stripPerRowTiff(rows, 1));
      expect(image._tag).toBe("Success");
      if (image._tag === "Success") {
        const bitmap = yield* Effect.promise(() => createImageBitmap(image.success));
        expect([bitmap.width, bitmap.height]).toEqual([1, rows]);
        bitmap.close();
      }
      const refused = yield* decoded(stripPerRowTiff(rows, 2));
      expect(refused._tag === "Failure" ? refused.failure.code : null).toBe("tiff-strip-layout");
    }),
);
