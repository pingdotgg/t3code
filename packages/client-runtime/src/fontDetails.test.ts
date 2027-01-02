import { describe, expect, it } from "vite-plus/test";

import { fontSample, readFontDetails } from "./fontDetails.ts";

const PANGRAM = "The quick brown fox jumps over the lazy dog.";

/** A TrueType font with the given characters, where only the drawn ones have an outline. */
function buildFont(characters: string, drawn: (character: string) => boolean): ArrayBuffer {
  const u16 = (...values: number[]) => values.flatMap((value) => [(value >> 8) & 255, value & 255]);
  const u32 = (...values: number[]) => values.flatMap((value) => u16(value >>> 16, value & 65535));
  const codes = [...characters].map((character) => character.codePointAt(0)!).sort((a, b) => a - b);
  const count = codes.length + 1;
  const square = [
    ...u16(1, 0, 0, 500, 500, 3, 0),
    1,
    1,
    1,
    1,
    ...u16(0, 500, 0, -500, 0, 0, 500, 0),
  ];
  const ends = [0, 0];
  for (const code of codes) {
    ends.push(ends.at(-1)! + (drawn(String.fromCodePoint(code)) ? square.length : 0));
  }
  const tables: Record<string, number[]> = {
    cmap: [
      ...u16(0, 1, 3, 10),
      ...u32(12),
      ...u16(12, 0),
      ...u32(16 + codes.length * 12, 0, codes.length),
      ...codes.flatMap((code, index) => u32(code, code, index + 1)),
    ],
    glyf: Array.from({ length: ends.at(-1)! / square.length }, () => square).flat(),
    head: [
      ...u32(0x10000, 0, 0, 0x5f0f3cf5),
      ...u16(0, 1000),
      ...u32(0, 0, 0, 0),
      ...u16(0, 0, 500, 500, 0, 8, 2, 1, 0),
    ],
    hhea: [
      ...u32(0x10000),
      ...u16(800, -200, 0, 500, ...Array<number>(11).fill(0), 0, count),
    ].slice(0, 36),
    hmtx: Array.from({ length: count }, () => u16(500, 0)).flat(),
    loca: u32(...ends),
    maxp: [...u32(0x10000), ...u16(count, ...Array<number>(13).fill(0))],
  };
  const entries = Object.entries(tables);
  const directory = [...u32(0x10000), ...u16(entries.length, 64, 2, 48)];
  const body: number[] = [];
  for (const [tag, data] of entries) {
    directory.push(
      ...[...tag].map((letter) => letter.charCodeAt(0)),
      ...u32(0, 12 + entries.length * 16 + body.length, data.length),
    );
    body.push(...data);
    while (body.length % 4 > 0) body.push(0);
  }
  return new Uint8Array([...directory, ...body]).buffer;
}

describe("fontSample", () => {
  const letters = "abcdefghijklmnopqrstuvwxyzT";
  const icons = "\u{e000}\u{e001}\u{f0000}";

  it("shows the icons of a font whose blank letters only spell icon names", () => {
    const details = readFontDetails(buildFont(letters + icons, (c) => !letters.includes(c)))!;
    expect(details.characters).toHaveLength(30);
    expect(fontSample(PANGRAM, details)).toBe(icons);
    expect(details.hasLatin).toBe(false);
    // Typing an icon name still reaches the font, which draws the icon.
    expect([..."home"].every(details.supported)).toBe(true);
  });

  it("leaves blank icons out of the sample", () => {
    const blankIcons = Array.from({ length: 40 }, (_, index) =>
      String.fromCodePoint(0xe000 + index),
    ).join("");
    const details = readFontDetails(
      buildFont(letters + blankIcons + "\u{e028}", (c) => c === "\u{e028}"),
    )!;
    expect(fontSample(PANGRAM, details)).toBe("\u{e028}");
  });

  it("keeps the pangram for a font that draws letters beside its icons", () => {
    const details = readFontDetails(buildFont(letters + icons, () => true))!;
    expect(fontSample(PANGRAM, details)).toBe(PANGRAM);
    expect(details.hasLatin).toBe(true);
  });

  it("keeps the pangram for a color font, whose outlines are all blank", () => {
    const details = readFontDetails(buildFont(letters + icons, () => false))!;
    expect(fontSample(PANGRAM, details)).toBe(PANGRAM);
    expect(details.hasLatin).toBe(true);
  });
});
