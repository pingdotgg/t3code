import { describe, expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "mdast";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
  markdownForNativeParsing,
  markdownWithTableBreaks,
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
    ],
    [
      "tables",
      "Intro `src/math.ts:2`\n| `./README.md` | Fit |\n|---|---|\n| `./a.ts` | A |\n\nMore\n| a |\n|---|\n| b |",
    ],
    [
      "HTML",
      '<details>\n<summary>Files</summary>\n\nSee `src/math.ts:2`\n| `./README.md` |\n|---|\n| ok |\n<img alt="A &amp; B" src="https://example.com/a.png?a=1&amp;b=2">\n</details>',
    ],
  ])(
    "matches the separate file-link and table passes for every streamed prefix: %s",
    (name, fixture) => {
      for (const ending of ["\n", "\r\n", "\r"]) {
        const document = fixture.replaceAll("\n", ending);
        if (name === "tables") {
          const delimiter = "|---|---|";
          const end = document.indexOf(`${ending}${delimiter}`) + ending.length + delimiter.length;
          expect(
            markdownForNativeRendering(document.slice(0, end), ENRICHED_INLINE_FILE_LINK_REGEX),
          ).toBe(
            [
              "Intro [src/math.ts:2](<src/math.ts:2>)",
              "",
              "| [./README.md](<./README.md>) | Fit |",
              delimiter,
            ].join(ending),
          );
        }
        if (name === "tables") {
          const delimiter = "|---|";
          const end =
            document.lastIndexOf(`${ending}${delimiter}`) + ending.length + delimiter.length;
          expect(
            markdownForNativeRendering(document.slice(0, end), ENRICHED_INLINE_FILE_LINK_REGEX),
          ).toContain(["More", "", "| a |", delimiter].join(ending));
        }
        for (let length = 0; length <= document.length; length++) {
          const prefix = document.slice(0, length);
          const expected = markdownWithTableBreaks(
            previousFileLinks(markdownForNativeParsing(prefix), ENRICHED_INLINE_FILE_LINK_REGEX),
          );
          expect(
            markdownForNativeRendering(prefix, ENRICHED_INLINE_FILE_LINK_REGEX),
            JSON.stringify(prefix),
          ).toBe(expected);
        }
      }
    },
  );

  it("becomes a link to the same path", () => {
    expect(rewrite("See `/tmp/claude-1000/...`.")).toBe("See `/tmp/claude-1000/...`.");
    expect(rewrite("See `bin/python3.12`.")).toBe("See [bin/python3.12](<bin/python3.12>).");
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
