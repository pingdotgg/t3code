import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { expect, it } from "vite-plus/test";
import { renderedMarkdownText } from "./ChunkedMarkdown";

const count = (
  markdown: string,
  query: string,
  extensions?: Parameters<typeof renderedMarkdownText>[3],
) =>
  countThreadSearchOccurrences(
    renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" }, extensions),
    query,
  );

it("counts a phrase across repeated spaces in a block, but not across two blocks", () => {
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
});

it("skips the footnotes label that only screen readers get", () => {
  const markdown = "Release notes are out.[^1]\n\n[^1]: Footnotes live here.";
  expect(count(markdown, "notes")).toBe(2);
  expect(count(markdown, "Footnotes")).toBe(1);
  expect(count("[^1]\n\n[^1]: Detail here.", "Footnotes", { footnotes: "only" })).toBe(0);
  expect(count("[^1]\n\n[^1]: Detail here.", "Detail", { footnotes: "only" })).toBe(1);
});

it("searches a descriptive file link's label, not its hidden filename", () => {
  const markdown = "[Get the `notes.ts` packet](/repo/cases.zip) and [notes.ts](/repo/notes.ts)";
  expect(renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" })).toBe(
    "Get the notes.ts packet and notes.ts",
  );
  expect(
    renderedMarkdownText("[Get ![the manifest](./manifest.json)](/repo/cases.zip)", false, {
      cwd: "/repo",
      dir: "/repo",
    }),
  ).toBe("Get the manifest");
});

it.each([
  { windowsDrivePaths: false, text: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and app.ts." },
  { windowsDrivePaths: true, text: "See app.ts · ci/src, app.ts · c:/x and app.ts · repo/src." },
  {
    windowsDrivePaths: undefined,
    text: "See app.ts · ci/src, app.ts · c:/x and app.ts · repo/src.",
  },
])("keeps inline drive paths as code when windowsDrivePaths is $windowsDrivePaths", (row) => {
  const markdown = "See `C:\\ci\\src\\app.ts`, `c:\\x\\app.ts` and `src/app.ts`.";
  expect(
    renderedMarkdownText(markdown, false, {
      cwd: "/repo",
      dir: "/repo",
      windowsDrivePaths: row.windowsDrivePaths,
    }),
  ).toBe(row.text);
});
