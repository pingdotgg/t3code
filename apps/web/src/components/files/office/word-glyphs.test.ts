import type { GlyphRunPrimitive } from "@betteroffice/docx/layout/render";
import { expect, it } from "vite-plus/test";
import { withWholeMissingGlyphs } from "./word-glyphs";

const measure = {
  font: "",
  measureText: () => ({ width: 0 }),
} as unknown as OffscreenCanvasRenderingContext2D;

function run(text: string, docStart: number, clusters: number[]) {
  return {
    kind: "glyphRun",
    fontId: 1,
    size: 16,
    color: "#000",
    text,
    docStart,
    docEnd: docStart + 1,
    glyphs: clusters.map((cluster, index) => ({ id: 0, x: docStart * 10 + index, y: 20, cluster })),
  } satisfies GlyphRunPrimitive;
}

it("offsets joined glyph clusters by the UTF-8 length of the whole text before them", () => {
  // The engine can split an emoji's surrogate pair across runs; joined, the pair encodes as four bytes, not six.
  const runs = [run("a", 0, [0]), run("\uD83D", 1, [0]), run("\uDE00b", 2, [0]), run("c", 3, [0])];

  const [joined, ...rest] = withWholeMissingGlyphs(
    { pageIndex: 0, width: 100, height: 100, primitives: runs },
    measure,
  ).primitives;

  expect(rest).toEqual([]);
  expect(joined).toMatchObject({ text: "a\u{1F600}bc", docStart: 0, docEnd: 4 });
  expect(joined?.kind === "glyphRun" && joined.glyphs.map((glyph) => glyph.cluster)).toEqual([
    0, 1, 4, 6,
  ]);
  expect(runs[0]?.glyphs).toHaveLength(1);
});

it("joins bundled ZWJ emoji halves emitted with the joiner in the same run", () => {
  const segment = (text: string, docStart: number, clusters: number[], id: number, fontId = 4) => ({
    ...run(text, docStart, clusters),
    fontId,
    docEnd: docStart + text.length,
    glyphs: clusters.map((cluster, index) => ({ id, x: docStart * 10 + index, y: 20, cluster })),
  });
  const join = (runs: GlyphRunPrimitive[]) =>
    withWholeMissingGlyphs({ pageIndex: 0, width: 100, height: 100, primitives: runs }, measure)
      .primitives;

  const [runnerWoman, ...rest] = join([
    segment("\u{1F3C3}", 0, [0], 0),
    segment("\u200D\u2640", 2, [0, 3], 12, 0),
    segment("\uFE0F", 4, [0], 1),
  ]);
  expect(rest).toEqual([]);
  expect(runnerWoman).toMatchObject({
    text: "\u{1F3C3}\u200D\u2640\uFE0F",
    docStart: 0,
    docEnd: 5,
  });
  expect(
    runnerWoman?.kind === "glyphRun" && runnerWoman.glyphs.map((glyph) => glyph.cluster),
  ).toEqual([0, 4, 7, 10]);

  expect(
    join([segment("\u{1F3C3}", 0, [0], 0), segment("\u200Dx", 2, [0, 3], 12, 0)]),
  ).toHaveLength(2);
});

it("joins ASCII keycap emoji bases with their missing combining keycap mark", () => {
  const part = (text: string, docStart: number, ids: number[], fontId = 1) => ({
    ...run(text, docStart, []),
    fontId,
    docEnd: docStart + text.length,
    glyphs: ids.map((id, index) => ({ id, x: docStart * 10 + index, y: 20, cluster: 0 })),
  });
  const join = (runs: GlyphRunPrimitive[]) =>
    withWholeMissingGlyphs({ pageIndex: 0, width: 100, height: 100, primitives: runs }, measure)
      .primitives;

  const [keycap, ...rest] = join([part("1", 0, [400], 0), part("\uFE0F\u20E3", 1, [3, 0])]);
  expect(rest).toEqual([]);
  expect(keycap).toMatchObject({ text: "1\uFE0F\u20E3", docStart: 0, docEnd: 3 });
  expect(keycap?.kind === "glyphRun" && keycap.glyphs.map((glyph) => glyph.cluster)).toEqual([
    0, 1, 1,
  ]);

  expect(join([part("1", 0, [400], 0), part("\u20E3", 1, [0])])).toMatchObject([
    { docStart: 0, docEnd: 2 },
  ]);

  expect(join([part("1", 0, [400], 0), part("\u{1F44D}", 1, [0])])).toHaveLength(2);
  expect(
    join([part("1", 0, [400], 0), part("2", 1, [401], 0), part("\uFE0F\u20E3", 2, [3, 0])]),
  ).toHaveLength(2);
});

it("joins right-to-left emoji runs in document order and shrinks them to fit", () => {
  const rtl = (text: string, docStart: number, x: number, id = 0) => ({
    ...run(text, docStart, [0]),
    rtl: true,
    docEnd: docStart + text.length,
    glyphs: [{ id, x, y: 20, cluster: 0, advance: 8 }],
  });
  const fit = {
    font: "",
    measureText: () => ({ width: 50 }),
  } as unknown as OffscreenCanvasRenderingContext2D;
  const page = (primitives: GlyphRunPrimitive[]) =>
    withWholeMissingGlyphs({ pageIndex: 0, width: 100, height: 100, primitives }, fit).primitives;
  const [family, ...rest] = page([
    rtl("\u{1F467}", 12, 10),
    rtl("\u200D", 11, 20, 2),
    rtl("\u{1F469}", 9, 20),
    rtl("\u200D", 8, 30, 2),
    rtl("\u{1F468}", 6, 30),
  ]);
  expect(rest).toEqual([]);
  expect(family).toMatchObject({
    text: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
    docStart: 6,
    docEnd: 14,
    rtl: true,
  });
  expect(family?.kind === "glyphRun" && family.glyphs.map((g) => [g.x, g.cluster])).toEqual([
    [10, 14],
    [20, 11],
    [20, 7],
    [30, 4],
    [30, 0],
  ]);
  expect(family).toMatchObject({ fallbackFont: "8.96px sans-serif" });
});
