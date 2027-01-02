import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { expect, it } from "vite-plus/test";

import {
  collectFindRuns,
  findMatchRect,
  findRangesIn,
  findRunRange,
  splitMathRange,
} from "./findRuns.ts";
import { markdownFileHtml, markdownFindText, renderWordsHtml } from "./wordsMarkdown.ts";

const scope = (html: string) => {
  const element = document.createElement("div");
  element.innerHTML = html;
  document.body.append(element);
  return element;
};

it("finds a phrase across a CRLF and highlights the node's own text (#49190)", () => {
  const element = scope("<p></p>");
  element.querySelector("p")?.append("first\r\nneedle");
  expect(findRangesIn(element, "first needle").map(String)).toEqual(["first\r\nneedle"]);
  element.remove();
});

it("walks nested token siblings across comments but stops at ignored content, as apps/web (#58042)", () => {
  const element = scope(
    "<pre><code><span>con<!--gap--><i>st</i></span> <span>n</span> = 1; " +
      "<span>con</span><span data-thread-find-ignore>skip</span>st n</code></pre>",
  );
  expect(findRangesIn(element, "const n").map(String)).toEqual(["const n"]);
  element.remove();
});

it("skips text only screen readers get, such as the footnotes label, as apps/web (#52381)", () => {
  const element = scope(
    '<p>Release notes</p><section class="footnotes"><h2 class="sr-only">Footnotes</h2><ol><li><p>More notes</p></li></ol></section>',
  );
  expect(
    findRangesIn(element, "notes").map((range) => range.startContainer.parentElement?.tagName),
  ).toEqual(["P", "P"]);
  element.remove();
});

it("finds a search snippet's phrase across a message's repeated spaces, as apps/web (#51477)", () => {
  const element = scope('<span style="white-space: pre-wrap">Please deploy  Café today</span>');
  expect(findRangesIn(element, "deploy Café").map(String)).toEqual(["deploy  Café"]);
  element.remove();
});

it("counts an off-screen piece's phrase across repeated spaces, but not across two blocks, as apps/web (#51477)", () => {
  const count = (markdown: string, query: string) =>
    countThreadSearchOccurrences(
      markdownFindText(renderWordsHtml(markdown), markdown, undefined),
      query,
    );
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
});

it("counts an off-screen piece's typeset formulas as their source, as apps/web (#68720)", () => {
  const markdown = "Energy $E = mc^2$ holds.\n\n$$\n\\alpha\n$$";
  const text = markdownFindText(markdownFileHtml(markdown), markdown, undefined);
  expect(countThreadSearchOccurrences(text, "Energy $E = mc^2$ holds")).toBe(1);
  expect(countThreadSearchOccurrences(text, "holds. $$")).toBe(0);
});

it("counts an off-screen piece's code and image file chips by their labels, as apps/web (#51470)", () => {
  const markdown = "Read `src/main.ts` and ![notes](docs/report.pdf).";
  const text = markdownFindText(renderWordsHtml(markdown), markdown, "/repo");
  expect(countThreadSearchOccurrences(text, "main.ts")).toBe(1);
  expect(countThreadSearchOccurrences(text, "report.pdf")).toBe(1);
});

it("reads collapsed spaces as shown for file find and highlights the original text, as apps/web (#50965)", () => {
  const element = scope("<p>alpha   beta\n\tgamma</p>");
  const [run] = collectFindRuns(element, true);
  expect(run?.text).toBe("alpha beta gamma");
  const offset = run ? findThreadSearchOccurrences(run.text, "beta gamma")[0] : undefined;
  expect(run && offset !== undefined && String(findRunRange(run, offset, 10))).toBe(
    "beta\n\tgamma",
  );
  element.remove();
});

it("finds a descriptive file link by its label, not its hidden filename, as apps/web (#53085)", () => {
  const markdown = "[Get the `notes.ts` packet](/repo/cases.zip) and [notes.ts](/repo/notes.ts)";
  const text = markdownFindText(renderWordsHtml(markdown), markdown, "/repo");
  expect(countThreadSearchOccurrences(text, "packet")).toBe(1);
  expect(countThreadSearchOccurrences(text, "cases.zip")).toBe(0);
  expect(countThreadSearchOccurrences(text, "notes.ts")).toBe(2);
});

it("finds a typeset formula by its TeX and tints it whole instead of its glyphs, as apps/web (#62421)", () => {
  const element = scope(
    '<p>Energy is <span data-markdown-math="inline"><svg aria-label="E=mc^2"><text>E</text></svg></span> here.</p>',
  );
  const math = element.querySelector<HTMLElement>("[data-markdown-math]")!;
  // Thread find reads the formula; file find and copy-free runs leave it out as before.
  expect(findRangesIn(element, "mc^2")).toEqual([]);
  const [inside] = findRangesIn(element, "mc^2", true);
  expect(splitMathRange(inside!)).toEqual({ text: [], math: [math] });
  // A phrase from the prose into the formula paints the prose and tints the formula.
  const [across] = findRangesIn(element, "is E=mc", true);
  const parts = splitMathRange(across!);
  expect(parts.text.map(String)).toEqual(["is "]);
  expect(parts.math).toEqual([math]);
  element.remove();
});

it("places a match in a collapsed fold where the fold's summary shows, as apps/web (#66973)", () => {
  const element = scope(
    '<section><p style="height: 40px; margin: 0">Summary</p>' +
      '<div hidden="until-found"><p style="height: 2000px; margin: 0"></p><p>needle</p></div></section>' +
      "<p>after</p>",
  );
  const section = element.querySelector("section")!;
  const [range] = findRangesIn(element, "needle");
  expect(findMatchRect(range!, element).bottom).toBe(section.getBoundingClientRect().bottom);
  element.remove();
});
