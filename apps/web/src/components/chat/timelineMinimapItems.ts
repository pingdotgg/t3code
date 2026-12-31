import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";
import { GITHUB_ALERT_MARKER } from "@t3tools/shared/markdownGithubAlerts";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import type { Nodes } from "hast";

import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import { isEscapedAlertQuote, isMarkdownHardBreak, markdownTree } from "~/markdown/wordsHast";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export type KnowsModel = (instanceId: string, model: string) => boolean;

interface ModelChips {
  /** Read on the first mention, so a text without one never asks for the catalog. */
  readonly catalog: () => KnowsModel;
  knowsModel?: KnowsModel;
  /** The last block of a cut text. Text past the cut can still lengthen its last word, or make it a heading, code or a link. */
  readonly unfinished: Nodes | undefined;
  /** A `[` came earlier in this block of a cut text. A definition past the cut can make what follows it a link's label. */
  bracketed?: boolean;
}

// The elements whose text ChatMarkdown turns into chips, outside code and links.
const CHIP_PARENTS = new Set(["p", "li", "th", "td"]);

export interface TimelineMinimapItem {
  readonly id: string;
  readonly rowIndex: number;
  readonly userText: string | null;
  readonly assistantText: string | null;
}

export function deriveTimelineMinimapItems(
  rows: ReadonlyArray<MessagesTimelineRow>,
): TimelineMinimapItem[] {
  const items: TimelineMinimapItem[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message" || row.message.role !== "user") {
      continue;
    }

    items.push({
      id: row.id,
      rowIndex: index,
      userText: isAttachmentOnlyBootstrapPrompt(row.message.text) ? "" : row.message.text,
      assistantText: resolveFinalAssistantTextForTurn(rows, index),
    });
  }
  return items;
}

function resolveFinalAssistantTextForTurn(
  rows: ReadonlyArray<MessagesTimelineRow>,
  userRowIndex: number,
) {
  let finalAssistantText: string | null = null;
  for (let index = userRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") {
      continue;
    }
    if (row.message.role === "user") {
      break;
    }
    if (row.message.role === "assistant" && /\S/.test(row.message.text)) {
      finalAssistantText = row.message.text;
    }
  }
  return finalAssistantText;
}

// Elements whose children run together; every other element is separated by a space.
// A tight list item holds its text bare, without the paragraph a loose one wraps it in.
const INLINE_PARENTS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
  "em",
  "strong",
  "del",
  "a",
  "code",
  "span",
  "sup",
  "sub",
  // Inline raw HTML the chat keeps.
  "b",
  "i",
  "s",
  "strike",
  "ins",
  "kbd",
  "q",
  "samp",
  "tt",
  "var",
  // Raw HTML blocks that hold one run of text, like a paragraph.
  "summary",
  "dt",
  "dd",
  // Inline raw HTML the chat unwraps to its text.
  "u",
  "mark",
  "small",
  "big",
  "abbr",
  "cite",
  "dfn",
  "font",
  "time",
]);

// Blocks stay apart even inside an element whose inline children run together, like paragraphs in a dd.
const BLOCK_CHILDREN = new Set([
  "p",
  "div",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "dl",
  "table",
  "details",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

function isInlineImage(node: Nodes | undefined): boolean {
  if (node?.type !== "element") return false;
  if (node.tagName === "img") return true;
  if (node.tagName !== "a") return false;
  const children = node.children.filter(
    (child) => child.type !== "text" || child.value.trim() !== "",
  );
  const child = children[0];
  return children.length === 1 && child?.type === "element" && child.tagName === "img";
}

// Labels of neighbouring badge images get a space; an empty image neither adds nor breaks one.
function inlineChildrenText(
  children: ReadonlyArray<Nodes>,
  chips: ModelChips | undefined,
  chipped: boolean,
): string {
  let text = "";
  let afterLabeledImage = false;
  for (const child of children) {
    const value = markdownNodeText(child, chips, chipped);
    if (child.type === "element" && BLOCK_CHILDREN.has(child.tagName)) {
      text += ` ${value} `;
      afterLabeledImage = false;
      continue;
    }
    const image = isInlineImage(child);
    if (image && value === "") continue;
    text += image && afterLabeledImage ? ` ${value}` : value;
    afterLabeledImage = image;
  }
  return text;
}

// `chipped` text is where the message shows a known model as a chip; it reads as the model's slug.
function markdownNodeText(node: Nodes, chips?: ModelChips, chipped = false): string {
  if (node.type === "text") {
    if (!chips || !chipped) return node.value;
    const { value } = node;
    const cut = chips.unfinished !== undefined;
    const bracketed = chips.bracketed;
    if (cut) chips.bracketed ||= value.includes("[");
    return composerModelMentionsToPlainText(value, (_source, { instanceId, model, start }) =>
      !bracketed &&
      !(cut && value.lastIndexOf("[", start) !== -1) &&
      (chips.knowsModel ??= chips.catalog())(instanceId, model)
        ? model
        : undefined,
    );
  }
  if (node.type === "element" && node.tagName === "br") return " ";
  if (node.type === "element" && node.tagName === "img") return String(node.properties.alt ?? "");
  if (node.type === "element" && node.tagName === "input" && node.properties.type === "checkbox") {
    return node.properties.checked ? "[x]" : "[ ]";
  }
  if (node.type !== "element" && node.type !== "root") return "";
  // Footnote markers and the footnote list are not part of the message's prose.
  if (
    node.type === "element" &&
    (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
  )
    return "";
  if (node.type === "element" && node.tagName === "blockquote") {
    // A GitHub alert's marker shows as the callout's label, as wordsHast reads it, not as text.
    const paragraph = node.children.find((child) => child.type === "element");
    const first = paragraph?.type === "element" && paragraph.tagName === "p" ? paragraph : null;
    const opening = first?.children[0];
    const alert = opening?.type === "text" ? GITHUB_ALERT_MARKER.exec(opening.value) : null;
    if (
      opening?.type === "text" &&
      alert &&
      !isEscapedAlertQuote(node) &&
      (alert[0].endsWith("\n") ||
        first?.children.length === 1 ||
        isMarkdownHardBreak(first?.children[1]))
    ) {
      opening.value = opening.value.slice(alert[0].length);
    }
  }
  const inside = node === chips?.unfinished ? undefined : chips;
  const chipsText =
    node.type === "element" &&
    (CHIP_PARENTS.has(node.tagName) ||
      (chipped && node.tagName !== "code" && node.tagName !== "a"));
  if (inside && node.type === "element" && CHIP_PARENTS.has(node.tagName)) inside.bracketed = false;
  const text =
    node.type === "element" && INLINE_PARENTS.has(node.tagName)
      ? inlineChildrenText(node.children, inside, chipsText)
      : node.children.map((child) => markdownNodeText(child, inside, chipsText)).join(" ");
  // Like copied text: 10<sup>6</sup> is not 106.
  if (node.type === "element" && node.children.every((child) => child.type === "text")) {
    const scripted = scriptNumber(node.tagName, text);
    if (scripted !== null) return scripted;
  }
  // A thread autolink's only text is its URL.
  return node.type === "element" && node.tagName === "a" && parseThreadLinkHref(text) !== null
    ? "a thread"
    : text;
}

/** Markdown parsed as the chat reads it: a single `~` stays text. */
function chatMarkdownTree(markdown: string, options?: { escapeHtml?: boolean }) {
  return markdownTree(renderCodexDirectivesForCopy(markdown), { ...options, singleTilde: false });
}

/** Markdown as one line of the text it renders, without markup or link targets. */
export function markdownPlainText(markdown: string, options?: { escapeHtml?: boolean }): string {
  return markdownNodeText(chatMarkdownTree(markdown, options)).replace(/\s+/g, " ").trim();
}

// The tooltip shows a few lines; bound parsing work for long messages and streaming responses.
function markdownMinimapPreview(
  markdown: string | null,
  catalog: (() => KnowsModel) | undefined,
  options?: { escapeHtml?: boolean },
) {
  if (markdown === null) return null;
  const end = splitsSurrogatePair(markdown, 1_500) ? 1_499 : 1_500;
  const tree = chatMarkdownTree(markdown.slice(0, end), options);
  const unfinished =
    markdown.length > end
      ? tree.children.findLast(
          (child) => child.type === "element" && child.properties.dataFootnotes === undefined,
        )
      : undefined;
  const compact = markdownNodeText(tree, catalog && { catalog, unfinished })
    .replace(/\s+/g, " ")
    .trim();
  return compact.length > 0 ? compact : null;
}

// Quote and chip text is literal, so Markdown sees each as a character the message lacks.
function userMessagePreview(text: string, catalog: (() => KnowsModel) | undefined) {
  const hidden = new Map<string, string>();
  let code = 0xe000;
  const hide = (literal: string) => {
    while (text.includes(String.fromCharCode(code))) code += 1;
    hidden.set(String.fromCharCode(code), literal.replace(/\s+/g, " ").trim());
    return String.fromCharCode(code++);
  };
  let markdown = replaceComposerContextReferences(text, (reference) => hide(reference.label));
  for (const { source } of collectAssistantCitations(markdown))
    markdown = markdown.replace(source, () => hide(assistantCitationsToPlainText(source)));
  const preview = markdownMinimapPreview(markdown, catalog, { escapeHtml: true });
  const line = preview?.replace(/[\uE000-\uF8FF]/g, (token) => hidden.get(token) ?? token);
  return line ? line.slice(0, splitsSurrogatePair(line, 1_500) ? 1_499 : 1_500) : null;
}

/** `catalog` gives the models a message shows as chips; a mention of any other stays as written. */
export function resolveTimelineMinimapPreview(
  item: TimelineMinimapItem | null,
  catalog?: () => KnowsModel,
): TimelineMinimapItem | null {
  return item === null
    ? null
    : {
        ...item,
        userText: item.userText === null ? null : userMessagePreview(item.userText, catalog),
        assistantText: markdownMinimapPreview(item.assistantText, catalog),
      };
}
