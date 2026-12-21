import { describe, expect, it } from "vite-plus/test";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  remarkCodexDirectives,
  renderCodexDirectivesForCopy,
  renderCodexInlineDirectivesAsMarkdown,
  splitCodexArtifactTemplateMarkdown,
} from "./codexMarkdownDirectives.ts";
import { parseMarkdownFileLink, resolveMarkdownFileLinkTarget } from "./markdownLinks.ts";

interface TestNode {
  readonly type: string;
  readonly value?: string;
  readonly url?: string;
  readonly position?: {
    readonly start: { readonly offset?: number };
    readonly end: { readonly offset?: number };
  };
  readonly data?: {
    readonly hName?: string;
    readonly hProperties?: Readonly<Record<string, unknown>>;
  };
  readonly children?: readonly TestNode[];
}

const FILE_CITATION = ':codex-file-citation{path="outputs/report.xlsx" purpose="output"}';
const FOLLOW_UP =
  ':codex-followup[Prepare print version]{prompt="Prepare the document for printing."}';
const ARTIFACT_TEMPLATE =
  '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}';

function parse(markdown: string): TestNode {
  const processor = unified().use(remarkParse).use(remarkCodexDirectives);
  return processor.runSync(processor.parse(markdown), { value: markdown }) as TestNode;
}

function parseOrdinaryMarkdown(markdown: string): TestNode {
  return unified().use(remarkParse).parse(markdown) as TestNode;
}

describe("remarkCodexDirectives", () => {
  it("still renders directives when the file carries no source", () => {
    const processor = unified().use(remarkParse).use(remarkCodexDirectives);
    const tree = processor.runSync(processor.parse(FILE_CITATION)) as TestNode;
    expect(tree.children?.[0]?.children?.[0]).toMatchObject({ type: "link" });
  });

  it("resolves a sandbox drive citation written with backslashes", () => {
    const source = String.raw`:codex-file-citation{path="sandbox:C:\Users\test\report.md" line_range_start="7"}`;
    const link = parse(source).children?.[0]?.children?.[0];
    expect(resolveMarkdownFileLinkTarget(link?.url, "C:\\work")).toBe(
      "C:\\Users\\test\\report.md:7",
    );
  });

  it.each([
    ["sandbox:C:%5CUsers%5Creport.md", "C:\\Users\\report.md:7", "report.md"],
    ["sandbox:/C:%5CUsers%5Creport.md", "C:\\Users\\report.md:7", "report.md"],
    ["sandbox:C:%2FUsers%2Freport.md", "C:/Users/report.md:7", "report.md"],
    ["sandbox:C:\\src\\C#\\report#1.md", "C:\\src\\C#\\report#1.md:7", "report#1.md"],
    ["sandbox:/tmp/a?b.md", "/tmp/a?b.md:7", "a?b.md"],
    ["C:\\Users\\my%20report.md", "C:\\Users\\my%20report.md:7", "my%20report.md"],
  ])(
    "preserves the file target when rendering and copying a citation to %s",
    (path, target, label) => {
      const source = `:codex-file-citation{path="${path}" line_range_start="7"}`;
      for (const markdown of [source, renderCodexInlineDirectivesAsMarkdown(source)]) {
        const link = parse(markdown).children?.[0]?.children?.[0];
        expect(resolveMarkdownFileLinkTarget(link?.url, "C:\\work")).toBe(target);
        expect(link?.children).toMatchObject([{ type: "text", value: label }]);
      }
    },
  );

  it("renders a file citation as a link without changing its source position", () => {
    const markdown = `Created ${FILE_CITATION}.`;
    const link = parse(markdown).children?.[0]?.children?.[1];

    expect(link).toMatchObject({
      type: "link",
      url: "outputs/report.xlsx",
      children: [{ type: "text", value: "report.xlsx" }],
      position: {
        start: { offset: markdown.indexOf(FILE_CITATION) },
        end: { offset: markdown.indexOf(FILE_CITATION) + FILE_CITATION.length },
      },
    });
  });

  it("renders an artifact template as semantic block metadata", () => {
    expect(parse(ARTIFACT_TEMPLATE).children?.[0]).toMatchObject({
      type: "paragraph",
      children: [],
      data: {
        hName: "div",
        hProperties: {
          dataCodexArtifactTemplate: "true",
          dataArtifactKind: "document",
          dataDisplayName: "Hello World",
          dataSkillName: "artifact-template-hello-world",
        },
      },
    });
  });

  it.each([
    "Meeting at 10:30",
    ":::note\ncontent\n:::",
    ':codex-file-citation-extra{path="outputs/report.xlsx"}',
    ':codex-followup-extra[Label]{prompt="Prompt"}',
  ])("does not change unrelated colon syntax: %s", (markdown) => {
    expect(parse(markdown)).toEqual(parseOrdinaryMarkdown(markdown));
  });

  it.each([
    ':codex-file-citation{purpose="output"}',
    ":codex-followup[Prepare print version]",
    ':codex-followup[ ]{prompt="Prepare the document for printing."}',
  ])("keeps malformed supported directives literal: %s", (markdown) => {
    expect(parse(markdown)).toEqual(parseOrdinaryMarkdown(markdown));
  });
});

describe.each([
  { name: "renderCodexDirectivesForCopy", render: renderCodexDirectivesForCopy },
  { name: "renderCodexInlineDirectivesAsMarkdown", render: renderCodexInlineDirectivesAsMarkdown },
])("$name file citation round trips", ({ render }) => {
  // regression: #12243 copied Codex citations keep their backslashes
  it.each([
    ["C:\\Users\\test\\[draft]\\report.md", "C:\\Users\\test\\[draft]\\report.md"],
    ["\\\\server\\share\\report.md", "\\\\server\\share\\report.md"],
    ["/tmp/report%5C.md", "/tmp/report%5C.md"],
    ["~\\reports\\draft.md", "~/reports/draft.md"],
    ["reports/100% #1? draft.md", "reports/100% #1? draft.md"],
    ["./reports/draft.md", "./reports/draft.md"],
  ])("preserves the literal path and line: %s", (path, linkPath) => {
    const markdown = render(`:codex-file-citation{path="${path}" line_range_start="7"}`);
    const link = parseOrdinaryMarkdown(markdown).children?.[0]?.children?.[0];

    expect(link?.type).toBe("link");
    expect(parseMarkdownFileLink(link?.url ?? "")).toEqual({ path: linkPath, line: 7 });
  });

  it("keeps an entity-like ampersand in the path literal", () => {
    const markdown = render(
      ':codex-file-citation{path="/tmp/a&amp;copy;.txt" line_range_start="7"}',
    );
    const link = parseOrdinaryMarkdown(markdown).children?.[0]?.children?.[0];

    expect(link?.type).toBe("link");
    expect(parseMarkdownFileLink(link?.url ?? "")).toEqual({ path: "/tmp/a&copy;.txt", line: 7 });
  });

  it("keeps literal tildes in the visible filename", () => {
    const markdown = render(':codex-file-citation{path="reports/~~final~~.txt"}');
    const parsed = unified().use(remarkParse).use(remarkGfm).parse(markdown) as TestNode;
    const link = parsed.children?.[0]?.children?.[0];

    expect(link).toMatchObject({
      type: "link",
      url: "./reports/~~final~~.txt",
      children: [{ type: "text", value: "~~final~~.txt" }],
    });
  });

  it("preserves a table row when the cited path contains a pipe", () => {
    const markdown = render(
      '| File | Note |\n| --- | --- |\n| :codex-file-citation{path="reports/a&#124;b.txt"} | ok |',
    );
    const table = unified().use(remarkParse).use(remarkGfm).parse(markdown).children[0] as TestNode;
    const cells = table.children?.[1]?.children;
    const link = cells?.[0]?.children?.[0];

    expect(cells).toHaveLength(2);
    expect(link).toMatchObject({
      type: "link",
      url: "./reports/a%7Cb.txt",
      children: [{ type: "text", value: "a|b.txt" }],
    });
    expect(parseMarkdownFileLink(link?.url ?? "")).toEqual({ path: "./reports/a|b.txt" });
    expect(cells?.[1]?.children).toMatchObject([{ type: "text", value: "ok" }]);
  });
});

describe("native Markdown adapters", () => {
  it("renders follow-up suggestions as their label Markdown", () => {
    expect(
      renderCodexInlineDirectivesAsMarkdown(
        `- ${FOLLOW_UP}\n- :codex-followup[Review **document**]{prompt="Review it."}`,
      ),
    ).toBe("- Prepare print version\n- Review **document**");
  });

  it.each([
    `\\${FILE_CITATION}`,
    `\`${FILE_CITATION}\``,
    `[See ${FILE_CITATION}](https://example.com)`,
  ])("does not render excluded citation syntax: %s", (markdown) => {
    expect(renderCodexInlineDirectivesAsMarkdown(markdown)).toBe(markdown);
  });

  it("renders citations where chat does with gfm, and as written in native footnote code", () => {
    const citation = ':codex-file-citation{path="src/app.ts" line_range_start="12"}';
    const link = "[app.ts](<src/app.ts#L12>)";
    const gfm = (markdown: string) =>
      renderCodexInlineDirectivesAsMarkdown(markdown, { gfm: true });
    const footnote = `[^1]: Summary\n\n    Updated ${citation}.`;
    expect(gfm(footnote)).toBe(`[^1]: Summary\n\n    Updated ${link}.`);
    expect(renderCodexInlineDirectivesAsMarkdown(footnote)).toBe(footnote);
    expect(gfm(`\uFEFF参考 https://example.com。${citation}`)).toBe(
      `\uFEFF参考 https://example.com。${link}`,
    );
    const code = `[^1]: Summary\n\n        code ${citation}`;
    expect(gfm(code)).toBe(code);
  });

  it("splits artifact cards from surrounding native Markdown", () => {
    expect(splitCodexArtifactTemplateMarkdown(`Before\n\n${ARTIFACT_TEMPLATE}\n\nAfter`)).toEqual([
      { kind: "markdown", markdown: "Before\n\n", sourceOffset: 0 },
      {
        kind: "artifact-template",
        sourceOffset: 8,
        template: {
          artifactKind: "document",
          displayName: "Hello World",
          skillDirectory: "/Users/test/.codex/skills/artifact-template-hello-world",
          skillName: "artifact-template-hello-world",
        },
      },
      {
        kind: "markdown",
        markdown: "\n\nAfter",
        sourceOffset: 8 + ARTIFACT_TEMPLATE.length,
      },
    ]);
  });

  it("leaves malformed and code artifact-template examples in Markdown", () => {
    const malformed = '::artifact-template{display_name="Hello World"}';
    const code = `\`${ARTIFACT_TEMPLATE}\``;
    expect(splitCodexArtifactTemplateMarkdown(malformed)).toEqual([
      { kind: "markdown", markdown: malformed, sourceOffset: 0 },
    ]);
    expect(splitCodexArtifactTemplateMarkdown(code)).toEqual([
      { kind: "markdown", markdown: code, sourceOffset: 0 },
    ]);
  });
});

describe("directive copy adapter", () => {
  it("copies the Markdown representations shown by citation chips and template cards", () => {
    expect(
      renderCodexDirectivesForCopy(
        `Created ${FILE_CITATION}.\n\n${ARTIFACT_TEMPLATE}\n\n- ${FOLLOW_UP}`,
      ),
    ).toBe(
      "Created [report.xlsx](<outputs/report.xlsx>).\n\nHello World (Document template)\n\n- Prepare print version",
    );
  });
});
