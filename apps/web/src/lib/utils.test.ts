import { describe, expect, it } from "vite-plus/test";

import { normalizeSearchText } from "./utils";

describe("normalizeSearchText", () => {
  it("keeps distinct vowel spellings while ignoring accents and presentation selectors", () => {
    for (const [first, second] of [
      ["किताब", "कताब"],
      ["कुताब", "कताब"],
      ["นิด", "นัด"],
    ] as const) {
      expect(normalizeSearchText(first)).not.toBe(normalizeSearchText(second));
    }
    expect(normalizeSearchText("⚠️")).toBe(normalizeSearchText("⚠"));
    expect(normalizeSearchText("קָטָן")).toBe(normalizeSearchText("קטן"));
  });
  it("folds ASCII and Unicode labels to the same comparable form", () => {
    expect(normalizeSearchText("  Open\tIn  Editor \n")).toBe("open in editor");
    expect(normalizeSearchText("  Café Ｒésumé ")).toBe("cafe resume");
    expect(normalizeSearchText("ΛΌΓΟΣ λόγος")).toBe("λογοσ λογοσ");
  });
});
