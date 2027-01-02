import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { renderWordsHtml } from "../../lib/wordsMarkdown.ts";

/** Tags whose text a one-line preview keeps apart from its neighbours. */
export const BLOCK_TAGS = new Set([
  "BLOCKQUOTE",
  "BR",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
  "LI",
  "OL",
  "P",
  "PRE",
  "SUMMARY",
  "TABLE",
  "TD",
  "TH",
  "TR",
  "UL",
]);

function previewText(node: Node, githubEmoji: boolean, inCode: boolean): string {
  if (node instanceof Text)
    return githubEmoji && !inCode ? expandGithubEmojiAliases(node.data) : node.data;
  if (node instanceof Element) {
    // An inline image separates the words around it.
    if (node.tagName === "IMG") {
      const alt = node.getAttribute("alt");
      return alt === null ? " " : ` ${alt} `;
    }
    // A task list item keeps whether it is done, as the expanded comment shows.
    if (node instanceof HTMLInputElement && node.type === "checkbox")
      return node.hasAttribute("checked") ? "[x]" : "[ ]";
    // Footnote markers and the footnote list are not part of the comment's prose.
    if (node.hasAttribute("data-footnotes") || node.hasAttribute("data-footnote-ref")) return "";
  } else if (!(node instanceof DocumentFragment)) return "";
  const code =
    inCode || (node instanceof Element && (node.tagName === "CODE" || node.tagName === "PRE"));
  const text = [...node.childNodes].map((child) => previewText(child, githubEmoji, code)).join("");
  return node instanceof Element && BLOCK_TAGS.has(node.tagName) ? ` ${text} ` : text;
}

/** apps/web's pullRequestCommentPreview: a comment's Markdown as one line of readable text. */
export function pullRequestCommentPreview(body: string, provider: string): string {
  if (typeof document === "undefined") return body.replace(/\s+/gu, " ").trim();
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(body, false, false, false);
  const githubEmoji = sourceControlClients.find(provider)?.githubEmoji ?? false;
  return previewText(template.content, githubEmoji, false).replace(/\s+/gu, " ").trim();
}
