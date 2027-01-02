import { describe, expect, it } from "vite-plus/test";

import { highlightAssistantCitation } from "@t3tools/shared/assistantCitationHighlight";
import { collectMobileAssistantTextSelectors } from "./assistantCitationSelection";

/** A citation made the way Cite makes one, from text selected in the rendered reply. */
function cite(markdown: string, selected: string, occurrence = 0) {
  const selectors = collectMobileAssistantTextSelectors(markdown, "0:0", selected);
  const selector = selectors[occurrence]?.selector;
  if (!selector) throw new Error(`no selector for ${JSON.stringify(selected)}`);
  return selector;
}

const TEMPLATE =
  '::artifact-template{skill_name="memo" skill_directory="/skills/memo" display_name="Memo" artifact_kind="document"}';

describe("highlightAssistantCitation", () => {
  it.each([
    ["plain text", "Reads the manifest first.", "manifest", "Reads the ==manifest== first."],
    [
      "a passage across bold",
      "Reads the **manifest** first.",
      "the manifest first",
      "Reads ==the== **==manifest==** ==first==.",
    ],
    [
      "link text but not its destination",
      "See [the docs](https://example.com/a?x=1) now.",
      "the docs",
      "See [==the docs==](https://example.com/a?x=1) now.",
    ],
    [
      "a passage across paragraphs",
      "First line here.\n\nSecond line here.",
      "here. Second",
      "First line ==here.==\n\n==Second== line here.",
    ],
    [
      "each line of a passage across a soft break",
      "First line\nsecond line.",
      "line second",
      "First ==line==\n==second== line.",
    ],
    ["a whole code span", "Call `clamp` here.", "clamp", "Call ==`clamp`== here."],
    [
      "literal equals signs",
      "If a == b then mark it.",
      "mark it",
      "If a \\=\\= b then ==mark it==.",
    ],
    [
      "text near formulas, which stay as written",
      "Mark it.\n\nx == y and \\(a == b\\) holds.\n\nx == y and $a == b$ holds.",
      "Mark it",
      "==Mark it==.\n\nx \\=\\= y and \\(a == b\\) holds.\n\nx \\=\\= y and $a == b$ holds.",
    ],
    ["text touching an equals sign", "Set x=y=z here.", "y", "Set x\\===y==\\=z here."],
    [
      "text above a saved template, whose directive still parses",
      `Saved the deck.\n${TEMPLATE}`,
      "the deck",
      `Saved ==the deck==.\n${TEMPLATE}`,
    ],
  ])("marks %s", (_, markdown, selected, expected) => {
    expect(highlightAssistantCitation(markdown, cite(markdown, selected))).toBe(expected);
  });

  it("marks the occurrence the citation's context points at", () => {
    const markdown = "First run it once. Then run it once more.";
    expect(highlightAssistantCitation(markdown, cite(markdown, "run it once", 1))).toBe(
      "First run it once. Then ==run it once== more.",
    );
  });

  it.each([
    ["an autolink", "Open https://example.com now.", "example.com"],
    ["an entity", "Tom &amp; Jerry", "Tom & Jerry"],
    ["a label that names its reference", "See [docs].\n\n[docs]: https://example.com", "docs"],
  ])("leaves %s unmarked", (_, markdown, selected) => {
    expect(highlightAssistantCitation(markdown, cite(markdown, selected))).toBeNull();
  });

  it("returns null when the quote is no longer in the reply", () => {
    const citation = cite("Reads the manifest first.", "manifest");
    expect(highlightAssistantCitation("Something else entirely.", citation)).toBeNull();
  });
});
