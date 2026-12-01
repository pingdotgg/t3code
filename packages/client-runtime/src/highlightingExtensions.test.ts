import "./highlightingExtensions.ts";

import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import { describe, expect, it } from "vite-plus/test";

describe("highlighting extensions", () => {
  it.each([
    ["src/init.luau", "lua"],
    ["styles/page.xsl", "xml"],
    ["styles/page.xslt", "xml"],
    ["docs/MAIN.PY", "python"],
    ["src/foo.D.TS", "typescript"],
  ])("%s highlights as %s", (path, language) => {
    expect(getFiletypeFromFileName(path)).toBe(language);
  });
});
