import { assert, it } from "@effect/vitest";

import {
  fileSearchDisplayPaths,
  fileSearchMatcher,
  fileSearchRanges,
} from "./FileSearchResults.ts";

const marks = (pattern: string, lines: ReadonlyArray<string>) => {
  const matcher = fileSearchMatcher(pattern, lines);
  return lines.flatMap((line) =>
    fileSearchRanges(line, matcher).map((range) => line.trim().slice(range.start, range.end)),
  );
};

it("highlights the pattern on each matched line", () => {
  assert.deepStrictEqual(
    marks("export const \\w+", ['export const heading = "intro";', "export const second = 2;"]),
    ["export const heading", "export const second"],
  );
});

it("highlights every case of the pattern once a line shows the search ignored case", () => {
  assert.deepStrictEqual(marks("todo", ["// TODO: rename the todo list", "// Todo: drop this"]), [
    "TODO",
    "todo",
    "Todo",
  ]);
});

it("highlights the way ripgrep reads Unicode in the pattern", () => {
  assert.deepStrictEqual(
    marks("[🚀✨]|\\p{Emoji_Presentation}", ['label: "🚀 Launch"', 'done: "🎉"']),
    ["🚀", "🎉"],
  );
  // Valid only without the `u` flag, as ripgrep accepts it.
  assert.deepStrictEqual(marks("a\\-b", ["a-b"]), ["a-b"]);
});

it("highlights matches anchored to the line's indentation, in the trimmed preview, as apps/web (#55549)", () => {
  assert.deepStrictEqual(marks("^ {2}TODO", ["  TODO: check"]), ["TODO"]);
  assert.deepStrictEqual(marks("\\W", [`${" ".repeat(20)}foo();`]), ["(", ")", ";"]);
  assert.deepStrictEqual(marks("TODO", [`  TODO${"x".repeat(995)}`]), ["TODO"]);
});

it("shows original paths only for files whose labels collide, as apps/web (#60690)", () => {
  assert.deepStrictEqual(
    fileSearchDisplayPaths(["config.py", "demo/config.py", "a.ts"], "/repo/demo"),
    ["config.py", "demo/config.py", "demo/a.ts"],
  );
});
