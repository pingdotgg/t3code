import { describe, expect, it } from "vite-plus/test";

import { markdownPlainText } from "./markdownPlainText.ts";

describe("markdownPlainText", () => {
  it("drops bold and code marks but keeps code as written", () => {
    expect(markdownPlainText("**Done** in `a__b_c`, see __init__")).toBe(
      "Done in a__b_c, see init",
    );
    expect(markdownPlainText('Log:\n  ```json\n  {"a__b": 1}\n  ```\nafter')).toBe(
      'Log:\n{"a__b": 1}\nafter',
    );
    expect(markdownPlainText("```\ncut **short**")).toBe("cut **short**");
  });
});
