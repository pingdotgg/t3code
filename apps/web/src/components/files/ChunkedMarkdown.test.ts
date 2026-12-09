import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { expect, it } from "vite-plus/test";
import { renderedMarkdownText } from "./ChunkedMarkdown";

const count = (markdown: string, query: string) =>
  countThreadSearchOccurrences(
    renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" }),
    query,
  );

it("counts a phrase across repeated spaces in a block, but not across two blocks", () => {
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
});
