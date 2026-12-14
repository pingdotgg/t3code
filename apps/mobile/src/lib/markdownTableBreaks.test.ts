import { describe, expect, it } from "vite-plus/test";
import { markdownForNativeRendering, markdownWithTableBreaks } from "./markdownDocument";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";

const table = "| Company | Fit |\n|---|---|\n| Acme | A |";

describe("tables right under a line of text", () => {
  it("closes AST-confirmed single-column delimiters with a leading pipe only", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const delimiter of ["| ---", "| :---", "| ---:", "| :---:"]) {
        const source = ["- Intro", "  | Name |", `  ${delimiter}`, "  | Alice |"].join(ending);
        const expected = ["- Intro", "", "  | Name |", `  ${delimiter} |`, "  | Alice |"].join(
          ending,
        );
        expect(markdownWithTableBreaks(source)).toBe(expected);
        expect(markdownWithTableBreaks(expected)).toBe(expected);
      }
    }
    expect(markdownWithTableBreaks("Name\n---\nAlice")).toBe("Name\n---\nAlice");
  });

  it("ends a list table before the next block outside its ancestor containers", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const next of [
        "## Next | note",
        "> Next | note",
        "```text|note\ncode\n```".replaceAll("\n", ending),
      ]) {
        const source = ["- Intro", "  Name", "  :---:", "  Alice", next].join(ending);
        expect(markdownWithTableBreaks(source)).toContain(["  | Alice |", "", next].join(ending));
        expect(markdownWithTableBreaks(markdownWithTableBreaks(source))).toBe(
          markdownWithTableBreaks(source),
        );
      }
      const quoted = ["> - Intro", ">   Name", ">   :---:", ">   Alice", "## Next | note"].join(
        ending,
      );
      expect(markdownWithTableBreaks(quoted)).toContain(
        [">   | Alice |", ">", "## Next | note"].join(ending),
      );
    }
  });

  it("ends a list table before the next item while retaining rows at its own indent", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const next of ["- Next | note", "2. Next | note"]) {
        const source = ["- Intro", "  Name", "  :---:", "  Alice", next].join(ending);
        const expected = ["- Intro", "", "  | Name |", "  | :---: |", "  | Alice |", "", next].join(
          ending,
        );
        expect(markdownWithTableBreaks(source)).toBe(expected);
        expect(markdownWithTableBreaks(expected)).toBe(expected);
      }
    }
    const rows =
      "- Intro\n  | Name | Other |\n  | --- | --- |\n  | Alice | value |\n  Bob | note\n- Next | note";
    expect(markdownWithTableBreaks(rows)).toContain("  | Bob | note |\n\n- Next | note");
  });

  it("separates a table from the paragraph it interrupts", () => {
    expect(markdownWithTableBreaks(`Companies on file\n${table}`)).toBe(
      `Companies on file\n\n${table}`,
    );
  });

  it("normalizes aligned single-column tables with and without a paragraph break", () => {
    for (const delimiter of [":---", ":---:", "---:"]) {
      const normalized = `- Intro\n\n  | Name |\n  | ${delimiter} |\n  | Alice`;
      expect(markdownWithTableBreaks(`- Intro\n  Name\n  ${delimiter}\n  Alice`)).toBe(normalized);
      expect(markdownWithTableBreaks(`- Intro\n  Name\n  ${delimiter}\n  Alice\n`)).toBe(
        normalized + " |\n",
      );
      expect(markdownWithTableBreaks(`- Intro\n\n  Name\n  ${delimiter}\n  Alice`)).toBe(
        normalized,
      );
    }
    expect(
      markdownForNativeRendering(
        "- Intro\n\n  `src/a.ts`\n  :---:\n  `src/b.ts`",
        ENRICHED_INLINE_FILE_LINK_REGEX,
      ),
    ).toBe("- Intro\n\n  | [src/a.ts](<src/a.ts>) |\n  | :---: |\n  | [src/b.ts](<src/b.ts>)");
    const setext = "- Intro\n\n  Name\n  ---\n  Alice";
    expect(markdownWithTableBreaks(setext)).toBe(setext);
  });

  it("keeps an adjacent heading outside the table in its own container", () => {
    for (const prefix of ["", "  ", "> ", ">   "]) {
      const intro =
        prefix === ""
          ? "Intro"
          : prefix === "> "
            ? "> Intro"
            : prefix.includes(">")
              ? "> - Intro"
              : "- Intro";
      const source = `${intro}\n${prefix}| Name |\n${prefix}| --- |\n${prefix}| Alice |\n${prefix}## Next`;
      const expected = `${intro}\n${prefix.trimEnd()}\n${prefix}| Name |\n${prefix}| --- |\n${prefix}| Alice |\n${prefix.trimEnd()}\n${prefix}## Next`;
      expect(markdownWithTableBreaks(source)).toBe(expected);
      expect(markdownWithTableBreaks(expected)).toBe(expected);
    }
    const cell = "- Intro\n  | Name |\n  | --- |\n  | ## actual cell |";
    expect(markdownWithTableBreaks(cell)).toBe(cell.replace("- Intro\n", "- Intro\n\n"));
  });

  it("keeps an ordered marker in an AST-confirmed table header", () => {
    const source = "- Intro\n  2. Name | Value\n  --- | ---\n  a | 1";
    const expected = "- Intro\n\n  | 2. Name | Value\n  --- | ---\n  | a | 1";
    expect(markdownWithTableBreaks(source)).toBe(expected);
    expect(markdownWithTableBreaks(expected)).toBe(expected);
    const piped = source.replace("2. Name", "| 2. Name");
    expect(markdownWithTableBreaks(piped)).toBe(expected);
  });

  it("protects bare ordered markers in aligned one-column table headers", () => {
    for (const marker of ["2.", "2)"]) {
      const source = `- Intro\n  ${marker}\n  :---:\n  Alice`;
      const expected = `- Intro\n\n  | ${marker} |\n  | :---: |\n  | Alice`;
      expect(markdownWithTableBreaks(source)).toBe(expected);
      expect(markdownWithTableBreaks(expected)).toBe(expected);
    }
  });

  it("adds one opening pipe to a numbered header with an escaped pipe", () => {
    const source = "- Intro\n  2. A \\| B\n  | --- |\n  Alice";
    expect(markdownWithTableBreaks(source)).toContain("  | 2. A \\| B |");
  });

  it("protects bare unordered markers in confirmed table headers", () => {
    for (const marker of ["+", "*"]) {
      const source = `- Intro\n  ${marker}\n  :---:\n  Alice`;
      const expected = `- Intro\n\n  | ${marker} |\n  | :---: |\n  | Alice`;
      expect(markdownWithTableBreaks(source)).toBe(expected);
      expect(markdownWithTableBreaks(expected)).toBe(expected);
    }
  });

  it("keeps a Setext underline out of table-header repair", () => {
    const source = "- Intro\n  -\n  :---:\n  Alice";
    expect(markdownWithTableBreaks(source)).toBe(source);
  });

  it("ends a table before HTML siblings without moving actual cell content", () => {
    for (const prefix of ["", "  ", "> ", ">   "]) {
      const intro =
        prefix === ""
          ? "Intro"
          : prefix === "> "
            ? "> Intro"
            : prefix.includes(">")
              ? "> - Intro"
              : "- Intro";
      for (const html of ["<!-- note -->", "<div>note</div>"]) {
        const source = `${intro}\n${prefix}| Name |\n${prefix}| --- |\n${prefix}| Alice |\n${prefix}${html}\n${prefix}## Next`;
        const expected = `${intro}\n${prefix.trimEnd()}\n${prefix}| Name |\n${prefix}| --- |\n${prefix}| Alice |\n${prefix.trimEnd()}\n${prefix}${html}\n${prefix}## Next`;
        expect(markdownWithTableBreaks(source)).toBe(expected);
        expect(markdownWithTableBreaks(expected)).toBe(expected);
      }
    }
    const cell = "- Intro\n  | Name |\n  | --- |\n  | <!-- note --> ## cell |";
    expect(markdownWithTableBreaks(cell)).toBe(cell.replace("- Intro\n", "- Intro\n\n"));
  });

  it("keeps adjacent fenced code and other block siblings outside a normalized table", () => {
    for (const following of [
      "~~~sh\n  echo hi\n  ~~~",
      "```sh\n  echo hi\n  ```",
      "- Next",
      "> Quoted",
    ]) {
      const source = `- Intro\n\n  Name\n  :---:\n  Alice\n  ${following}`;
      const expected = `- Intro\n\n  | Name |\n  | :---: |\n  | Alice |\n\n  ${following}`;
      expect(markdownWithTableBreaks(source)).toBe(expected);
      expect(markdownWithTableBreaks(expected)).toBe(expected);
    }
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
