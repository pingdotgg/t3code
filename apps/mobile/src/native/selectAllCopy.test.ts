import { describe, expect, it } from "vite-plus/test";
import { isSelectAllCopy } from "./selectAllCopy";

// A heading and paragraph, a code block, a one-word heading, as three views joined with "\n".
const prose = "Intro\nFirst paragraph of the file.";
const rendered = {
  text: `${prose}\nconst a = 1;\nUsage`,
  blocks: [
    { start: 0, end: prose.length, kind: "text" as const },
    { start: prose.length + 1, end: prose.length + 13, kind: "code" as const },
    { start: prose.length + 14, end: prose.length + 19, kind: "text" as const },
  ],
};

describe("isSelectAllCopy", () => {
  it.each([
    ["a whole prose view", { start: 0, end: prose.length }, "plain", true],
    ["a whole prose view as Markdown", { start: 0, end: prose.length }, "markdown", true],
    ["a range from the start", { start: 0, end: 5 }, "plain", false],
    ["a range up to the end", { start: 6, end: prose.length }, "plain", false],
    ["a view that is one word", { start: 0, end: 5 }, "plain", false],
    ["a whole code block", { start: 0, end: 12 }, "plain", false],
    ["image URLs", { start: 0, end: prose.length }, "imageUrls", false],
  ] as const)("%s", (_name, selection, format, expected) => {
    expect(isSelectAllCopy({ format, selection }, rendered)).toBe(expected);
  });
});
