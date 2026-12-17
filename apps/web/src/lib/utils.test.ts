import { describe, expect, it } from "vite-plus/test";

import { normalizeSearchText } from "./utils";

describe("normalizeSearchText", () => {
  it("folds ASCII and Unicode labels to the same comparable form", () => {
    expect(normalizeSearchText("  Open\tIn  Editor \n")).toBe("open in editor");
    expect(normalizeSearchText("  Café Ｒésumé ")).toBe("cafe resume");
    expect(normalizeSearchText("ΛΌΓΟΣ λόγος")).toBe("λογοσ λογοσ");
  });
});
