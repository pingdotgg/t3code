import { describe, expect, it } from "vite-plus/test";
import remarkParse from "remark-parse";
import { mSource } from "gt-i18n";
import { unified } from "unified";

import { markdownWithCodexArtifactTemplateNames } from "./codexArtifactTemplatesMarkdown.ts";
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

  it.each(["Meeting at 10:30"])("does not change unrelated colon syntax: %s", (markdown) => {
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
    ["./reports/draft.md", "./reports/draft.md"],
  ])("preserves the literal path and line: %s", (path, linkPath) => {
    const markdown = render(`:codex-file-citation{path="${path}" line_range_start="7"}`);
    const link = parseOrdinaryMarkdown(markdown).children?.[0]?.children?.[0];

    expect(link?.type).toBe("link");
    expect(parseMarkdownFileLink(link?.url ?? "")).toEqual({ path: linkPath, line: 7 });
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

describe("markdownWithCodexArtifactTemplateNames", () => {
  it.each([
    "<strong>Saved</strong>",
    '<span title="a > b">Saved</span>',
    "<br> Saved",
    "Saved.\n<br>",
    "<strong>Saved\n</strong>",
    "<pre>Saved</pre>",
    "<div hidden>\n<pre>\n",
    "<! not a tag\n",
  ])("names a template after HTML outside a raw block: %s", (line) => {
    expect(markdownWithCodexArtifactTemplateNames(`${line}\n${ARTIFACT_TEMPLATE}`, mSource)).toBe(
      `${line}\n\n**Hello World**  \nDocument template\n`,
    );
  });

  it.each([
    `<div>Saved</div>\n${ARTIFACT_TEMPLATE}`,
    `<span title="a > b">\n${ARTIFACT_TEMPLATE}\n</span>`,
    `<div hidden>\n${ARTIFACT_TEMPLATE}\nInternal notes\n</div>`,
    `<pre>\n\n${ARTIFACT_TEMPLATE}\n</pre>`,
    `<div hidden>\n<!-- note --> tail\n${ARTIFACT_TEMPLATE}\n</div>`,
  ])("leaves a raw HTML block whole: %s", (markdown) => {
    expect(markdownWithCodexArtifactTemplateNames(markdown, mSource)).toBe(markdown);
  });

  it.each(["    ", "\t"])("preserves an indented example after inline HTML: %j", (indent) => {
    const markdown = `<strong>Saved</strong>\n${indent}${ARTIFACT_TEMPLATE}`;
    expect(markdownWithCodexArtifactTemplateNames(markdown, mSource)).toBe(markdown);
  });

  it.each([
    `<strong>Saved</strong>\n${ARTIFACT_TEMPLATE}\u2028is syntax`,
    `    Example:\u2029${ARTIFACT_TEMPLATE}`,
  ])("keeps Unicode separators inside a Markdown line: %s", (markdown) => {
    expect(markdownWithCodexArtifactTemplateNames(markdown, mSource)).toBe(markdown);
  });

  it("names a template indented to continue a list item", () => {
    const markdown = `1.  <strong>Saved</strong>\n    ${ARTIFACT_TEMPLATE}`;
    expect(markdownWithCodexArtifactTemplateNames(markdown, mSource)).toBe(
      "1.  <strong>Saved</strong>\n\n    **Hello World**  \nDocument template\n",
    );
  });

  it("names saved templates in place, but not in code or before the directive is complete", () => {
    const fence = `\`\`\`\n${ARTIFACT_TEMPLATE}\n\`\`\``;
    const unfinished = ARTIFACT_TEMPLATE.slice(0, -1);
    expect(
      markdownWithCodexArtifactTemplateNames(
        `Saved.\n${ARTIFACT_TEMPLATE}\nDone.\n\n- ${ARTIFACT_TEMPLATE}\n\n${fence}\n\n${unfinished}`,
        mSource,
      ),
    ).toBe(
      `Saved.\n\n**Hello World**  \nDocument template\n\nDone.\n\n- **Hello World**  \nDocument template\n\n${fence}\n\n${unfinished}`,
    );
  });
});
