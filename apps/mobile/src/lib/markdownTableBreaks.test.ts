import { describe, expect, it } from "vite-plus/test";
import { markdownForNativeRendering, markdownWithTableBreaks } from "./markdownDocument";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";

const table = "| Company | Fit |\n|---|---|\n| Acme | A |";

describe("tables right under a line of text", () => {
  it("separates a table from the paragraph it interrupts", () => {
    expect(markdownWithTableBreaks(`Companies on file\n${table}`)).toBe(
      `Companies on file\n\n${table}`,
    );
  });

  it("normalizes aligned single-column tables with and without a paragraph break", () => {
    for (const delimiter of [":---", ":---:", "---:"]) {
      const normalized = `- Intro\n\n  Name\n  | ${delimiter} |\n  Alice`;
      expect(markdownWithTableBreaks(`- Intro\n  Name\n  ${delimiter}\n  Alice`)).toBe(normalized);
      expect(markdownWithTableBreaks(`- Intro\n\n  Name\n  ${delimiter}\n  Alice`)).toBe(
        normalized,
      );
    }
    expect(
      markdownForNativeRendering(
        "- Intro\n\n  `src/a.ts`\n  :---:\n  `src/b.ts`",
        ENRICHED_INLINE_FILE_LINK_REGEX,
      ),
    ).toBe("- Intro\n\n  [src/a.ts](<src/a.ts>)\n  | :---: |\n  [src/b.ts](<src/b.ts>)");
    const setext = "- Intro\n\n  Name\n  ---\n  Alice";
    expect(markdownWithTableBreaks(setext)).toBe(setext);
  });

  it("leaves Markdown that already renders alone", () => {
    for (const markdown of [
      `Companies on file\n\n${table}`,
      `# Companies\n${table}`,
      `\`\`\`md\nCompanies on file\n${table}\n\`\`\``,
      "Not a table\n| a | b |\n|---|",
      "a | b\nplain text",
    ]) {
      expect(markdownWithTableBreaks(markdown)).toBe(markdown);
    }
  });
});
