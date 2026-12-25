import { describe, expect, it } from "vite-plus/test";

import { editsExactly } from "./markdownDocument";

describe("editing Markdown blocks", () => {
  it.each([
    ["a heading", "## Q1 proposal"],
    ["a paragraph", "Hi **Sam**, the *plan* has a [link](https://x.test/a?b=c_d) and `code`."],
    ["names and prices", "Ask @sam about $HOME, sam@example.com and $5."],
    ["a nested list", "- one\n- two\n  - *three*\n- four"],
    ["a numbered list", "1. one\n2. two"],
    ["tasks", "- [ ] open\n- [x] done"],
    ["a quote", "> one\n> two"],
    ["code", "```js\nconst a = 1;\n```"],
  ])("keeps %s exactly", (_name, markdown) => {
    expect(editsExactly(markdown)).toBe(true);
  });

  it("sends forms it would respell to the source editor", () => {
    expect(editsExactly("- an item wrapped\n  over two lines")).toBe(false);
  });
});
