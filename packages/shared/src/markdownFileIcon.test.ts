import { describe, expect, it } from "vite-plus/test";
import { resolveMarkdownFileIcon } from "./markdownFileIcon.ts";

describe("resolveMarkdownFileIcon", () => {
  it.each([
    "src/app.ts:42",
    "src/app.ts:42:5",
    "src/app.ts:42-64",
    "src/app.ts:42–64",
    "src/app.ts#L42",
    "src/app.ts#L42-L64",
    "src/app.ts#L42–L64",
    "src/app.ts#L42C5-L64C2",
  ])("resolves TypeScript icons for position suffix %s", (path) => {
    expect(resolveMarkdownFileIcon(path)).toBe("typescript");
  });
});
