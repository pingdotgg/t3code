import { expect, it } from "vite-plus/test";

import { plainSearchText } from "./messageSearchIndex";

it("preserves markdown escapes inside inline code spanning line breaks", () => {
  const text = "Check `before\nold\\_name\nafter` in the build.";
  expect(plainSearchText(text)).toBe(text);
});

it("does not let an unclosed code span continue across a blank line", () => {
  const text = "See `one\r\rSee \\_two\\_";
  expect(plainSearchText(text)).toBe("See `one\r\rSee _two_");
});
