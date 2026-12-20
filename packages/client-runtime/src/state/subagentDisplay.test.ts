import { describe, expect, it } from "vite-plus/test";

import {
  subagentCardDetail,
  subagentCardPreview,
  subagentDetailPreview,
  withoutCodeFences,
} from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });

  it("cuts long previews without splitting a grapheme", () => {
    const preview = (prefix: string, grapheme: string) =>
      subagentDetailPreview({
        status: "running",
        progress: `${prefix}${grapheme}${"x".repeat(9)}`,
      });
    expect(preview("a".repeat(278), "🇺🇸")).toBe(`${"a".repeat(278)}…`);
    expect(preview("a".repeat(276), "👩‍💻")).toBe(`${"a".repeat(276)}…`);
    expect(preview("a".repeat(279), "e\u0301")).toBe(`${"a".repeat(279)}…`);
  });
});

describe("subagent card text", () => {
  it("drops Markdown syntax and keeps the words", () => {
    const result =
      "Summary.\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`\n- see [docs](https://a.dev)";
    const text = "Summary. Follow-up Result: fixed all of snake_case see docs";
    expect(subagentCardDetail(result)).toBe(text);
    expect(subagentCardPreview({ status: "completed", result })).toBe(text);
    expect(subagentCardPreview({ status: "running", progress: "_Reading_ files" })).toBe(
      "Reading files",
    );
  });

  it("drops code fences and their language tags, and keeps the code as written", () => {
    const fenced = (result: string, text: string) => {
      expect(subagentCardDetail(result)).toBe(text);
      expect(subagentCardPreview({ status: "completed", result })).toBe(text);
    };
    fenced("Run this:\n```bash\nnpm test\n```\n**All** pass.", "Run this: npm test All pass.");
    fenced('- step\r\n  ~~~json\r\n  {"a": 1}\r\n  ~~~\r\n', 'step {"a": 1}');
    fenced('```python\nprint("_id_")\n```', 'print("_id_")');
    fenced("```diff\n- enabled: false\n+ enabled: true\n```", "- enabled: false + enabled: true");
    fenced("````md\n```ts\nconst a = 1;\n```\n````\ndone", "```ts const a = 1; ``` done");
    // A fence still streaming has no closing line yet.
    fenced("Trying:\n```sh\nls *_test*", "Trying: ls *_test*");
  });

  it("drops fence lines alone for callers that keep the rest as written", () => {
    expect(withoutCodeFences("Run this:\n```bash\nnpm test\n```\n**All** pass.")).toBe(
      "Run this:\nnpm test\n\n**All** pass.",
    );
  });

  it("leaves text that only looks like a fence alone", () => {
    expect(subagentCardDetail("Use ```foo``` inline\nthen `bar`")).toBe("Use foo inline then bar");
    expect(subagentCardDetail("```bash npm test\nthen more")).toBe("bash npm test then more");
    expect(subagentCardDetail("~~~ notes for later\nsecond line")).toBe(
      "~~~ notes for later second line",
    );
    expect(subagentCardDetail("Keep ~~old~~ and ~10ms")).toBe("Keep ~~old~~ and ~10ms");
    expect(subagentCardDetail(`\`\`\`${" ".repeat(40)}! a a`)).toBe("! a a");
    expect(subagentCardDetail("```   \nls\n```")).toBe("ls");
  });

  it("keeps characters that are not Markdown syntax", () => {
    for (const literal of [
      "The parser treats # as a comment marker.",
      "Issue #12: 2 * 3 * 4 = 24 and a*b*c",
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
      "Renamed my_var_name in __init__.py and _private_ones",
    ]) {
      expect(subagentCardDetail(literal)).toBe(literal);
      expect(subagentCardPreview({ status: "completed", result: literal })).toBe(literal);
    }
    expect(subagentCardDetail("**Added** `__init__.py` under `src/**/*.ts`")).toBe(
      "Added __init__.py under src/**/*.ts",
    );
  });

  it("hides the placeholder a child task ends with", () => {
    const result = "Child task ended with status completed";
    expect(subagentCardDetail(result)).toBeNull();
    expect(subagentCardPreview({ status: "completed", result })).toBeNull();
  });
});
