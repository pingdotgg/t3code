import { describe, expect, it } from "vite-plus/test";

import {
  subagentCardDetail,
  subagentCardPreview,
  subagentDetailPreview,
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

  it("truncates huge Markdown results cleanly without corrupting links", () => {
    const lead = "Summary with [docs](https://example.com/path/to/guide) and **bold** text. ";
    const huge = `${lead}${"word ".repeat(5000)}`;
    expect(huge.length).toBeGreaterThan(20_000);
    const expected = `Summary with docs and bold text. ${"word ".repeat(50)}`.slice(0, 280);
    expect(subagentCardPreview({ status: "completed", result: huge })).toBe(
      `${expected.trimEnd()}…`,
    );

    const longUrlLink = `[docs](https://example.com/${"a".repeat(4200)}) trailing`;
    expect(subagentCardPreview({ status: "completed", result: longUrlLink })).toBe("docs");

    const bracketUrlLink = `[docs](https://example.com/?filter[a]=1&p=${"a".repeat(4200)}) trailing`;
    expect(subagentCardPreview({ status: "completed", result: bracketUrlLink })).toBe("docs");
  });

  it("falls back when the preferred field is empty after Markdown stripping", () => {
    expect(
      subagentCardPreview({
        status: "completed",
        result: "- ",
        progress: "Fallback progress",
      }),
    ).toBe("Fallback progress");
  });
});
