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

  it("drops heading and bullet marks at line starts, short or cut", () => {
    const result = "Summary\n# Results\n  * One #9\n* **Two**\n- 2 * 3 in C#";
    const text = "Summary Results One #9 **Two** - 2 * 3 in C#";
    expect(subagentDetailPreview({ status: "completed", result })).toBe(text);
    expect(subagentDetailPreview({ status: "completed", result: `* a\n${result}` })).toBe(
      `a ${text}`,
    );
    expect(
      subagentDetailPreview({ status: "running", progress: `# ${result}\n${"x".repeat(300)}` }),
    ).toMatch(/^Summary Results One #9 \*\*Two\*\* - 2 \* 3 in C# x+…$/);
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
    for (const [code, text] of [
      ["Example:\n`# comment`", "Example: # comment"],
      ["`* text`", "* text"],
      ["- `# noqa` removed\n- `* text` kept", "# noqa removed * text kept"],
      [
        `\`## Setup\` heading added\n${"x".repeat(300)}`,
        `## Setup heading added ${"x".repeat(257)}…`,
      ],
    ] as const) {
      expect(subagentCardPreview({ status: "completed", result: code })).toBe(text);
    }
    expect(subagentCardDetail("**Added** `__init__.py` under `src/**/*.ts`")).toBe(
      "Added __init__.py under src/**/*.ts",
    );
  });

  it("keeps issue numbers, C# and code in a joined preview", () => {
    const joined = (detail: string) => subagentCardDetail(detail, { joined: true });
    expect(joined("Fixed #9 in the C# parser: `a * b` and `# comment` stay, a*b too")).toBe(
      "Fixed #9 in the C# parser: a * b and # comment stay, a*b too",
    );
    expect(joined("Done: ## Summary **Fixed `lexer.ts`** and *`a.ts`* - 2 * 3 = 6")).toBe(
      "Done: Summary Fixed lexer.ts and a.ts - 2 * 3 = 6",
    );
    expect(joined("Done: - Added a parser - Fixed #9")).toBe("Done: - Added a parser - Fixed #9");
    const panel = (result: string) =>
      joined(subagentDetailPreview({ status: "completed", result })!);
    expect(panel("Found three issues:\n\n* lexer drops tokens\n* parser hangs")).toBe(
      "Found three issues: lexer drops tokens parser hangs",
    );
    expect(panel("* **One**: a\n* **Two**: b")).toBe("One: a Two: b");
    expect(panel("Done.\n\n# Summary\n\nAll good")).toBe("Done. Summary All good");
    expect(joined(`**${"word ".repeat(4)}…`)).toBe("word word word word …");
    for (const [bold, text] of [
      ["**Lint**/**typecheck** pass", "Lint/typecheck pass"],
      ["**2**x faster", "2x faster"],
      ["Updated the **Button**s", "Updated the Buttons"],
      ["Example: `# comment` and 2**10 in *args", "Example: # comment and 2**10 in *args"],
    ] as const) {
      expect(joined(bold)).toBe(text);
    }
    expect(joined("Matched src/**/*.ts, then *.ts,*.js")).toBe(
      "Matched src/**/*.ts, then *.ts,*.js",
    );
  });

  it("hides the placeholder a child task ends with", () => {
    const result = "Child task ended with status completed";
    expect(subagentCardDetail(result)).toBeNull();
    expect(subagentCardPreview({ status: "completed", result })).toBeNull();
  });
});
