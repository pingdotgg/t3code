import { describe, expect, it } from "vite-plus/test";

import { normalizeSearchText } from "./utils";

describe("normalizeSearchText", () => {
  it("folds ASCII and Unicode labels to the same comparable form", () => {
    expect(normalizeSearchText("  Open\tIn  Editor \n")).toBe("open in editor");
    expect(normalizeSearchText("  Café Ｒésumé ")).toBe("cafe resume");
    expect(normalizeSearchText("ΛΌΓΟΣ λόγος")).toBe("λογοσ λογοσ");
    expect(normalizeSearchText("קָטָן")).toBe("קטן");
    expect(normalizeSearchText("⚠️")).toBe("⚠");
    expect(normalizeSearchText("أحمد")).toBe(normalizeSearchText("احمد"));
    expect(normalizeSearchText("عبد الرحمٰن")).toBe(normalizeSearchText("عبد الرحمن"));
    // Vowel signs spell different words, so they are not folded away like accents.
    expect(normalizeSearchText("किताब")).not.toBe(normalizeSearchText("कताब"));
    expect(normalizeSearchText("นิด")).not.toBe(normalizeSearchText("นัด"));
  });
});
