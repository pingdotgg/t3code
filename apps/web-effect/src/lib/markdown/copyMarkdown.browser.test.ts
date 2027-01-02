import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";
import { assignHeadingIds } from "./fragments.ts";
import { drawMentionChips, MARKDOWN_MENTION_TAG } from "./mentions.ts";

const draw = (markdown: string) => {
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = renderWordsHtml(markdown);
  assignHeadingIds(root);
  return root;
};

// The reply's Markdown as selecting all of it and copying gives it.
const copyAll = (markdown: string) => {
  const root = draw(markdown);
  const range = document.createRange();
  range.selectNodeContents(root);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  const copied = selection === null ? undefined : chatMarkdownClipboardPayload(selection)?.text;
  selection?.removeAllRanges();
  root.remove();
  return copied ?? "";
};

const shownText = (markdown: string) => {
  const root = draw(markdown);
  const text = root.textContent.trim();
  root.remove();
  return text;
};

it("copies a link to a heading with its destination, as apps/web (#52926)", () => {
  expect(copyAll("See [Setup](#setup).\n\n# Setup")).toContain("[Setup](#setup)");
});

it.each(["Expand $HOME/$USER first", "Wrap formulas in $...$ to render them"])(
  "copies literal dollar signs that paste back as written, as apps/web (#53279): %s",
  (value) => {
    const markdown = value.replaceAll("$", "\\$");
    expect(shownText(markdown)).toBe(value);
    expect(shownText(copyAll(markdown))).toBe(value);
  },
);

it("copies footnote references and definitions as Markdown, as apps/web (#52755)", () => {
  const copied = copyAll("Claim[^a].\n\n[^a]: First.");
  expect(copied).toContain("Claim[^1].");
  expect(copied).toContain("[^1]: First.");
  expect(copied).not.toContain("↩");
});

it("keeps a copied bare URL separate from the escaped punctuation after it, as apps/web (#52880)", () => {
  const url = "https://example.com/api/";
  const copied = copyAll(`CORS allows [${url}](${url})\\* only`);
  const root = draw(copied);
  expect(root.querySelector("a")?.getAttribute("href")).toBe(url);
  expect(root.textContent.trim()).toBe(`CORS allows ${url}* only`);
  root.remove();
});

it("draws a model in curly quotes or before ’s as a chip and keeps the punctuation, as apps/web", () => {
  const markdown = "Ask “model:codex/gpt-6.1” for model:codex/gpt-6.1’s view.";
  const root = draw(markdown);
  const model = {
    instanceId: "codex",
    model: "gpt-6.1",
    label: "GPT-6.1",
    providerLabel: "Codex",
    driver: "codex",
    providerDisplayName: "Codex",
    iconUrl: "",
    accent: "",
  };
  drawMentionChips(root, { models: [model], skills: [] }, { locale: "", canOpen: false });
  const chips = Array.from(root.querySelectorAll(MARKDOWN_MENTION_TAG));
  expect(chips.map((chip) => chip.getAttribute("source"))).toEqual([
    "model:codex/gpt-6.1",
    "model:codex/gpt-6.1",
  ]);
  expect(root.textContent.trim()).toBe("Ask “GPT-6.1” for GPT-6.1’s view.");
  root.remove();
});

it.each([
  {
    label: "a raw HTML image and the paragraph after it",
    source: '<img alt="Shot" src="https://example.com/shot.png">\n\nText after',
    text: "![Shot](https://example.com/shot.png)\n\nText after",
  },
  {
    label: "a raw HTML image and the rule after it",
    source: '<img alt="Shot" src="https://example.com/shot.png">\n\n---\n\nText after',
    text: "![Shot](https://example.com/shot.png)\n\n---\n\nText after",
  },
])("keeps $label apart when copied, as apps/web (#69524)", ({ source, text }) => {
  expect(copyAll(source)).toBe(text);
});
