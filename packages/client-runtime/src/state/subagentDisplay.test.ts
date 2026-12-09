import { describe, expect, it } from "vite-plus/test";

import { subagentCardDetail, subagentDetailPreview } from "./subagentDisplay.js";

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

describe("subagentCardDetail", () => {
  it("drops heading and emphasis markers, including after collapsed newlines", () => {
    const result = "## Done\n**Result:** fixed _all_ of `snake_case` in a*b*c\n## Next";
    expect(subagentCardDetail(result)).toBe("Done Result: fixed all of snake_case in a*b*c Next");
    expect(subagentCardDetail(subagentDetailPreview({ status: "completed", result }))).toBe(
      "Done Result: fixed all of snake_case in a*b*c Next",
    );
  });

  it("keeps code spans literal", () => {
    expect(subagentCardDetail("**Added** `__init__.py` in `src/**/*.ts` and `test/**/*.ts`")).toBe(
      "Added __init__.py in src/**/*.ts and test/**/*.ts",
    );
  });
});
