import { describe, expect, it } from "vite-plus/test";

import { fencedCodeMarkdown } from "./codeBlockMarkdown";

describe("fencedCodeMarkdown", () => {
  it.each([["a longer fence than the code's", "```\nx\n```", "md", "````md\n```\nx\n```\n````"]])(
    "writes %s",
    (_, code, language, expected) => {
      expect(fencedCodeMarkdown(code, language)).toBe(expected);
    },
  );
});
