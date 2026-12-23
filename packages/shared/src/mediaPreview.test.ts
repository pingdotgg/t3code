import { expect, it } from "vite-plus/test";

import { isRasterImagePreviewBytes } from "./mediaPreview.ts";

it("tells a raster image a preview draws from an SVG by its first bytes", () => {
  const bytes = (...values: number[]) => new Uint8Array([...values, 0, 0, 0, 0, 0, 0, 0, 0]);
  const text = (value: string) => new TextEncoder().encode(value);

  expect(isRasterImagePreviewBytes(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe(
    true,
  );
  expect(isRasterImagePreviewBytes(text("BM\u0000\u0000\u0000\u0000\u0000\u0000"))).toBe(true);
  expect(isRasterImagePreviewBytes(text("\u0000\u0000\u0000\u0018ftypheic\u0000\u0000"))).toBe(
    true,
  );
  expect(isRasterImagePreviewBytes(text("\u0000\u0000\u0000\u001cftypavif\u0000\u0000"))).toBe(
    true,
  );
  expect(isRasterImagePreviewBytes(text('<svg xmlns="http://www.w3.org/2000/svg">'))).toBe(false);
  expect(isRasterImagePreviewBytes(text('<?xml version="1.0"?><svg>'))).toBe(false);
  expect(isRasterImagePreviewBytes(new Uint8Array())).toBe(false);
});
