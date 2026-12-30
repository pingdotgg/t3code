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
import {
  collectComposerModelMentions,
  composerModelMentionsToPlainText,
} from "@t3tools/client-runtime/composer-model-mentions";
import type { Nodes } from "hast";

import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import { isEscapedAlertQuote, isMarkdownHardBreak, markdownTree } from "~/markdown/wordsHast";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type KnowsModel = (instanceId: string, model: string) => boolean;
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
function inlineChildrenText(children: ReadonlyArray<Nodes>): string {
  let text = "";
  let afterLabeledImage = false;
  for (const child of children) {
    const value = markdownNodeText(child);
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

function markdownNodeText(node: Nodes): string {
  if (node.type === "text") return node.value;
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
  const text =
    node.type === "element" && INLINE_PARENTS.has(node.tagName)
      ? inlineChildrenText(node.children)
      : node.children.map(markdownNodeText).join(" ");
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

interface ChipBlock {
  /** The text was cut here, so a literal backtick, `[` or `<` may open code or a link that ends past it. */
  readonly cut: boolean;
  opened: boolean;
}

// A `[` closed in the text is no open link, unless its destination follows.
const MAY_OPEN = /[`<]|\[(?![^[\]]*\](?!\())/;

// Code and links end with their block, so a cut leaves them open only in the last one.
function lastChipBlock(node: Nodes): Nodes | undefined {
  if (node.type !== "element" && node.type !== "root") return undefined;
  for (const child of node.children.toReversed()) {
    const block = lastChipBlock(child);
    if (block) return block;
  }
  return node.type === "element" && CHIP_PARENTS.has(node.tagName) ? node : undefined;
}

// Like the message: a known model in a paragraph, list item or table cell, outside code and links, reads as its slug.
function modelMentionsAsModels(
  node: Nodes,
  knowsModel: KnowsModel,
  cutBlock: Nodes | undefined,
  block?: ChipBlock,
): void {
  if (node.type === "text") {
    if (!block) return;
    const text = node.value;
    let read = 0;
    // Skips the slugs already written, which may hold brackets, as in `opus[1m]`.
    const opensBefore = (end?: number) =>
      (block.opened ||= block.cut && MAY_OPEN.test(text.slice(read, end)));
    // The message scans the text on each side of a quote or context chip by itself.
    node.value = text.replace(/[^\uE000-\uF8FF]+/g, (run, offset: number) =>
      composerModelMentionsToPlainText(
        run,
        (_source, { instanceId, model, start, end }) => {
          if (opensBefore(offset + start) || !knowsModel(instanceId, model)) return undefined;
          read = offset + end;
          return model;
        },
        collectComposerModelMentions(run),
      ),
    );
    opensBefore();
  } else if (node.type === "root") {
    for (const child of node.children) modelMentionsAsModels(child, knowsModel, cutBlock);
  } else if (node.type === "element" && node.tagName !== "code" && node.tagName !== "a") {
    const inside = CHIP_PARENTS.has(node.tagName)
      ? { cut: node === cutBlock, opened: false }
      : block;
    for (const child of node.children) modelMentionsAsModels(child, knowsModel, cutBlock, inside);
  }
}

interface MarkdownPlainTextOptions {
  readonly escapeHtml?: boolean;
  readonly singleTilde?: boolean;
  readonly knowsModel?: KnowsModel;
  /** The Markdown is the start of a longer text. */
  readonly cut?: boolean;
}

/** Markdown as one line of the text it renders, without markup or link targets. */
export function markdownPlainText(markdown: string, options?: MarkdownPlainTextOptions): string {
  const tree = markdownTree(renderCodexDirectivesForCopy(markdown), options);
  if (options?.knowsModel && markdown.includes("model:"))
    modelMentionsAsModels(tree, options.knowsModel, options.cut ? lastChipBlock(tree) : undefined);
  return markdownNodeText(tree).replace(/\s+/g, " ").trim();
}

// Finishes a token matching `whole` at the limit: the start of a model's slug can name another model.
function cutPreview(text: string, whole: RegExp): string {
  const end = splitsSurrogatePair(text, 1_500) ? 1_499 : 1_500;
  const cut = text.slice(0, end);
  if (text.length <= end || !whole.test(cut)) return cut;
  return cut + (/^[^\s,"']{0,256}/u.exec(text.slice(end, end + 512))?.[0] ?? "");
}

// The tooltip shows a few lines; bound parsing work for long messages and streaming responses.
function markdownMinimapPreview(markdown: string | null, options?: MarkdownPlainTextOptions) {
  if (markdown === null) return null;
  const text = cutPreview(markdown, /model:[^\s,"']*$/);
  const compact = markdownPlainText(text, { ...options, cut: text.length < markdown.length });
  return compact.length > 0 ? compact : null;
}

// Quote and chip text is literal, so Markdown sees each as a character the message lacks.
function userMessagePreview(text: string, options: MarkdownPlainTextOptions) {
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
  const preview = markdownMinimapPreview(markdown, {
    ...options,
    escapeHtml: true,
    singleTilde: false,
  });
  const line = preview?.replace(/[\uE000-\uF8FF]/g, (token) => hidden.get(token) ?? token);
  return line ? cutPreview(line, /[^\s,"']$/) : null;
}

/** `knowsModel` names the models a message shows as chips; other mentions stay as written. */
export function resolveTimelineMinimapPreview(
  item: TimelineMinimapItem | null,
  knowsModel?: KnowsModel,
): TimelineMinimapItem | null {
  if (item === null) return null;
  const options = knowsModel ? { knowsModel } : {};
  return {
    ...item,
    userText: item.userText === null ? null : userMessagePreview(item.userText, options),
    assistantText: markdownMinimapPreview(item.assistantText, options),
  };
}
