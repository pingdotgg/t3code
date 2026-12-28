import { describe, expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "mdast";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import { markdownWithProseFileLinks } from "@t3tools/shared/markdownProseFileLinks";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
  markdownWithHtml,
} from "./markdownDocument";

const rewrite = (markdown: string) =>
  markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

describe("absolute paths in prose", () => {
  it("become links without corrupting the source around them", () => {
    const path =
      "/tmp/claude-1000/-home-user--t3-worktrees-app-t3-abc123/session/scratchpad/notes.md";
    expect(rewrite(`Saved to ${path}.`)).toBe(`Saved to [${path}](<${path}>).`);
    expect(
      markdownForNativeRendering(
        "Intro /tmp/notes.md\n| a | c |\n|---|---|\n| `./a\\|b.ts` | b |",
        ENRICHED_INLINE_FILE_LINK_REGEX,
      ),
    ).toContain("[/tmp/notes.md](</tmp/notes.md>)");
    expect(rewrite(String.raw`See \* and /tmp/notes.md.`)).toBe(
      String.raw`See \* and [/tmp/notes.md](</tmp/notes.md>).`,
    );
    for (const decoded of [String.raw`See /tmp/a\_b.md.`, "See /tmp/a&copy;.md."])
      expect(rewrite(decoded)).toBe(decoded);
  });

  it("tells closing emphasis markers from a wildcard", () => {
    expect(rewrite("**see /tmp/a.md**:12")).toBe("**see [/tmp/a.md](</tmp/a.md>)**:12");
    expect(rewrite("see /tmp/*.log")).toBe("see /tmp/*.log");
  });

  it("links drive paths as written, except on a host that cannot open them", () => {
    const markdown = String.raw`See C:\me\.t3\a.png and /home/a/b.ts.`;
    const rewriteFor = (windowsDrivePaths: boolean | undefined) =>
      markdownWithInlineFileLinks(markdown, inlineCodeFileLinkRegexFor(windowsDrivePaths));
    expect(rewriteFor(undefined)).toBe(
      String.raw`See [C:\\me\\.t3\\a.png](<C:\\me\\.t3\\a.png>) and [/home/a/b.ts](</home/a/b.ts>).`,
    );
    expect(rewriteFor(false)).toBe(
      String.raw`See C:\me\.t3\a.png and [/home/a/b.ts](</home/a/b.ts>).`,
    );
  });
});

describe("inline code that names a file", () => {
  it("leaves drive paths as code on a host that cannot open them", () => {
    const markdown = "See `C:\\repo\\a.ts`, `C:\\Program Files\\app\\a.exe` and `/home/a/b.ts`.";
    const linked = (windowsDrivePaths: boolean | undefined) =>
      [
        ...markdownWithInlineFileLinks(
          markdown,
          inlineCodeFileLinkRegexFor(windowsDrivePaths),
        ).matchAll(/\]\(<([^>]+)>\)/g),
      ].map((match) => match[1]!.replaceAll("\\\\", "\\"));
    expect(linked(false)).toEqual(["/home/a/b.ts"]);
    // Older servers do not say, so their chips stay.
    expect(linked(undefined)).toEqual([
      String.raw`C:\repo\a.ts`,
      String.raw`C:\Program Files\app\a.exe`,
      "/home/a/b.ts",
    ]);
  });

  it.each([
    [
      "file links",
      "See `src/math.ts:2`, `C:\\repo\\a.ts`, `./src/a&copy;.ts`, and [`./README.md`](readme).",
      undefined,
    ],
    [
      "tables",
      "Intro `src/math.ts:2`\n| `./README.md` | Fit |\n|---|---|\n| `./a.ts` | A |\n\nMore\n| a |\n|---|\n| b |",
      undefined,
    ],
    [
      "HTML",
      '<details>\n<summary>Files</summary>\n\nSee `src/math.ts:2`\n| `./README.md` |\n|---|\n| ok |\n<img alt="A &amp; B" src="https://example.com/a.png?a=1&amp;b=2">\n</details>',
      undefined,
    ],
    [
      "summary file link",
      "<details>\n<summary> /tmp/a.ts </summary>\n\nText\n</details>",
      "**[/tmp/a.ts](</tmp/a.ts>)**",
    ],
    [
      "summary file link with surrounding text",
      "<details>\n<summary>Before /tmp/a.ts after</summary>\n\nText\n</details>",
      "**Before [/tmp/a.ts](</tmp/a.ts>) after**",
    ],
    [
      "summary file link across phrasing children",
      "Before <summary> /tmp/a.ts </summary> after",
      "**[/tmp/a.ts](</tmp/a.ts>)**",
    ],
    [
      "summary file link with padded line endings",
      "<details>\n<summary>\n /tmp/a.ts \n</summary>\n\nText\n</details>",
      "**[/tmp/a.ts](</tmp/a.ts>)**",
    ],
    [
      "summary file link preserves underscores",
      "<details>\n<summary> /tmp/foo_bar.md </summary>\n\nText\n</details>",
      "**[/tmp/foo_bar.md](</tmp/foo_bar.md>)**",
    ],
    [
      "summary file link inside stripped nested HTML",
      "<details><summary><span> /tmp/a.ts </span></summary>Text</details>",
      "**[/tmp/a.ts](</tmp/a.ts>)**",
    ],
    [
      "summary file link split across HTML children",
      "Before <summary><span> /tmp/a.ts </span></summary> after",
      "**[/tmp/a.ts](</tmp/a.ts>)**",
    ],
    [
      "summary inside an HTML link",
      '<a href="https://example.com"><summary> [title] </summary></a>',
      undefined,
    ],
  ])(
    "preserves the two-pass output for every streamed prefix: %s",
    (_name, fixture, expectedLink) => {
      for (const ending of ["\n", "\r\n", "\r"]) {
        const document = fixture.replaceAll("\n", ending);
        for (let length = 0; length <= document.length; length++) {
          const prefix = document.slice(0, length);
          const expected = previousTableBreaks(
            markdownWithProseFileLinks(
              previousFileLinks(markdownWithHtml(prefix), ENRICHED_INLINE_FILE_LINK_REGEX),
            ),
          );
          const rendered = markdownForNativeRendering(prefix, ENRICHED_INLINE_FILE_LINK_REGEX);
          expect(rendered, JSON.stringify(prefix)).toBe(expected);
          if (expectedLink && prefix === document) expect(rendered).toContain(expectedLink);
        }
      }
    },
  );

  it("becomes a link to the same path", () => {
    expect(rewrite("See `/tmp/claude-1000/...`.")).toBe("See `/tmp/claude-1000/...`.");
    expect(rewrite("See `bin/python3.12`.")).toBe("See `bin/python3.12`.");
    expect(rewrite("See `src/math.ts:2` and `./README.md`.")).toBe(
      "See [src/math.ts:2](<src/math.ts:2>) and [./README.md](<./README.md>).",
    );
    for (const path of [
      "src/數學.ts:2",
      "數學/math.ts:2",
      "數學.ts:2",
      "src/數學.ts:2-4",
      "docker/Dockerfile",
      "/Users/me/Path Test/notes with spaces.md",
      "~/Library/Mobile Documents/notes.md",
    ]) {
      expect(rewrite(`See \`${path}\`.`), path).toBe(`See [${path}](<${path}>).`);
    }
  });

  it("preserves the base summary label inside an HTML link", () => {
    expect(markdownWithHtml('<a href="https://example.com"><summary> [title] </summary></a>')).toBe(
      "[ ** \\[title\\] ** ](<https://example.com>)",
    );
  });

  it("keeps commands, identifiers and URLs as code", () => {
    const markdown =
      "Run `vp test run`, `/usr/bin/python3 -m venv .venv`, call `useMemo`, open `https://example.com/a.ts`.";
    expect(rewrite(markdown)).toBe(markdown);
  });

  it("leaves fenced code blocks and code already inside a link alone", () => {
    const markdown = "```\nsrc/math.ts:2\n```\n\n[`src/math.ts`](src/math.ts)";
    expect(rewrite(markdown)).toBe(markdown);
  });
});

// Freeze the pre-optimization passes so shared transform regressions cannot change the oracle.
const parser = unified().use(remarkParse).use(remarkGfm);
type MarkdownNode = Root | RootContent;
const INLINE_CODE_SPAN = /`+([^`\r\n]+)`+/g;

function previousFileLinks(markdown: string, fileLink: RegExp): string {
  if (![...markdown.matchAll(INLINE_CODE_SPAN)].some(([, code]) => fileLink.test(code!.trim())))
    return markdown;
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const escaped = node.value.replace(/[\\[\]&|]/g, "\\$&");
      if (
        start !== undefined &&
        end !== undefined &&
        fileLink.test(node.value) &&
        !/[<>]/.test(node.value)
      )
        edits.push({
          start,
          end,
          content: `[${escaped}](<${escaped}>)`,
        });
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node)
      node.children.forEach(visit);
  };
  visit(parser.parse(markdown));
  for (const edit of edits.toReversed())
    markdown = markdown.slice(0, edit.start) + edit.content + markdown.slice(edit.end);
  return markdown;
}

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

// Cheap pre-check for a delimiter row two lines below text, so most messages skip the parse.
function mayHaveTableUnderText(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 2; index < lines.length; index += 1) {
    if (isTableDelimiterRow(lines[index]!) && /[^\s>]/.test(lines[index - 2]!)) return true;
  }
  return false;
}

/**
 * GFM lets a table interrupt a paragraph, but the native parser (md4c) only starts a table
 * on a paragraph's first line, so a table right under a line of text renders as one
 * run-on paragraph. Insert the blank line md4c needs before each such table.
 */
function previousTableBreaks(markdown: string): string {
  if (!mayHaveTableUnderText(markdown)) return markdown;
  const lineStarts: number[] = [];
  const visit = (node: MarkdownNode) => {
    if (!("children" in node)) return;
    node.children.forEach((child, index) => {
      const previous = node.children[index - 1];
      const start = child.position?.start;
      if (
        child.type === "table" &&
        previous?.type === "paragraph" &&
        start?.offset !== undefined &&
        previous.position?.end.line === start.line - 1
      )
        lineStarts.push(
          Math.max(
            markdown.lastIndexOf("\n", start.offset - 1),
            markdown.lastIndexOf("\r", start.offset - 1),
          ) + 1,
        );
      visit(child);
    });
  };
  visit(parser.parse(markdown));
  for (const lineStart of lineStarts.toReversed()) {
    // The header row may be a lazy line without its container markers (`>` or list indent),
    // so copy the delimiter row's markers onto the blank line and the header row.
    const [, header = "", cells = "", ending = "\n", markers = ""] =
      /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(markdown.slice(lineStart)) ?? [];
    markdown =
      markdown.slice(0, lineStart) +
      `${markers.trimEnd()}${ending}${markers}${cells}` +
      markdown.slice(lineStart + header.length + cells.length);
  }
  return markdown;
}
