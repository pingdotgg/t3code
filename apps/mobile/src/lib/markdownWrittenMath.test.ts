import { describe, expect, it } from "vite-plus/test";
import { markdownWithWrittenMath } from "./markdownDocument";
import {
  parseEnrichedMarkdown,
  type EnrichedMarkdownAstNode,
} from "./parseEnrichedMarkdown.test-support";

// The flags the chat renders with when math rendering is off.
const FLAGS = {
  latexMath: false,
  hardSoftBreaks: false,
  admonitions: true,
  preserveWindowsPaths: true,
};

const shape = (node: EnrichedMarkdownAstNode): string =>
  node.type === "Text"
    ? (node.content ?? "")
    : `${node.type}(${(node.children ?? []).map(shape).join("|")})`;

const parsed = async (markdown: string) =>
  shape(await parseEnrichedMarkdown(markdownWithWrittenMath(markdown), FLAGS));

describe("markdownWithWrittenMath", () => {
  it("keeps a formula's TeX as written for the native parser", async () => {
    const formula = String.raw`$\mathcal{L}_{\text{data}} + \lambda \mathcal{L}_{\text{physics}}$`;
    expect(shape(await parseEnrichedMarkdown(formula, FLAGS))).toContain("Emphasis(");
    expect(await parsed(`_Loss_ (${formula})`)).toBe(
      `Document(Paragraph(Emphasis(Loss)| (${formula})))`,
    );
    // `f:\` reads as a Windows path, where the parser shows a backslash escape as written.
    const mapping = String.raw`$f:\mathbb{R}_{a} \to g:\mathbb{R}_{b}$ and $a\,b_{1}\\c_{2}$`;
    expect(await parsed(mapping)).toBe(`Document(Paragraph(${mapping}))`);
  });

  it("leaves prices, links and code alone", () => {
    const markdown =
      "Pay $5 for [page.ts](src/(app)/$id/page.ts) and $5-$10, `$x_1$ $y$`\n\n```math\na_1\n```";
    expect(markdownWithWrittenMath(markdown)).toBe(markdown);
  });
});
