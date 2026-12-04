import { expect, it } from "vite-plus/test";

import { collapsedTimelineCommentMarkdown, hasCommentBody } from "./PullRequestTimeline.logic";

it("keeps emoji whole at the collapsed comment preview limit", () => {
  const prefix = "a".repeat(1199);

  expect(collapsedTimelineCommentMarkdown(`${prefix}😀 trailing`)).toBe(prefix);
});

it.each([
  ["a root-relative image", "![diagram](/api/attachments/attach_1)"],
  ["a reference-style image", "![diagram][asset]\n\n[asset]: https://example.com/diagram.png"],
])("shows the body of a comment that is only %s", (_name, body) => {
  expect(hasCommentBody(body)).toBe(true);
});

it("shows an indented code block of an HTML comment", () => {
  expect(hasCommentBody("    <!-- literal -->")).toBe(true);
});

it.each([
  ["an empty review verdict", ""],
  ["a hidden marker", " \n<!-- review marker -->\n"],
  ["an unused link definition", "[asset]: https://example.com/diagram.png"],
])("omits the body of %s", (_name, body) => {
  expect(hasCommentBody(body)).toBe(false);
});
