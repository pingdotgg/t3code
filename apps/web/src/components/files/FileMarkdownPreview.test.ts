import { expect, it } from "vite-plus/test";
import { fileMarkdownBaseDir } from "./FileMarkdownPreview";

it("keeps a backslash in a POSIX file name inside the name", () => {
  expect(fileMarkdownBaseDir("/repo", "docs/a\\b.md")).toBe("/repo/docs/");
  expect(fileMarkdownBaseDir("/repo", "a\\b.md")).toBe("/repo");
});

it("splits Windows paths at either separator", () => {
  expect(fileMarkdownBaseDir("C:\\repo", "docs\\guide.md")).toBe("C:\\repo\\docs\\");
  expect(fileMarkdownBaseDir("\\\\server\\share", "docs/guide.md")).toBe(
    "\\\\server\\share\\docs\\",
  );
});
