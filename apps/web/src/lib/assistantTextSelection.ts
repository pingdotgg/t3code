import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";

import { MARKDOWN_CHROME_SELECTOR, mathWrapperOf } from "@t3tools/shared/markdownClipboard";

export {
  createAssistantTextSelector,
  findAssistantCitationText,
} from "@t3tools/shared/assistantCitations";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
  splitsSurrogatePair,
  type AssistantTextSelector,
} from "@t3tools/shared/assistantCitations";
export type { AssistantTextSelector } from "@t3tools/shared/assistantCitations";

export type AssistantCitationSourceAnchor = {
  source: HTMLElement;
  range: Range;
  viewport: HTMLElement;
  /** Where Cite was clicked, relative to `source`. */
  clickedAt?: { x: number; y: number };
};

export function findAssistantCitationSourceAnchor(
  document: Document,
  citation: AssistantCitation,
): AssistantCitationSourceAnchor | null {
  const source = [
    ...document.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
  ].find(
    (element) =>
      element.dataset.assistantCitationSource === citation.messageId &&
      element.dataset.assistantCitationEnvironment === citation.environmentId &&
      element.dataset.assistantCitationThread === citation.threadId,
  );
  const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
  if (!source || !viewport) return null;
  const range = resolveAssistantCitationRange(source, citation);
  return range ? { source, range, viewport } : null;
}

const CHIP_LABEL_SELECTOR = "[data-slot=context-chip-label]";
const NON_TEXT_SELECTOR = `input, textarea, select, [role=button], [contenteditable], ${MARKDOWN_CHROME_SELECTOR}, [hidden], [aria-hidden=true], script, style, template, noscript, svg`;
const EXCLUDED_SELECTOR = `button, ${NON_TEXT_SELECTOR}`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

/** A text node, or a whole rendered formula standing for its TeX. */
type TextChunk = {
  node: Text | Element;
  start: number;
  end: number;
  /** A block or line break lies between this chunk and the one before it. */
  separated: boolean;
  /** Text of a chip's name inside a button, which quotes left out before they kept chip names. */
  chipName: boolean;
};
type TextStream = { text: string; chunks: TextChunk[]; hasChipNames: boolean };

const isText = (node: Node): node is Text => node.nodeType === 3;

/** The element holding a chip's name, when `excluded` is a chip's button or the button around the
 * name. Every other button is a control. A chip's trigger may replace its `data-slot`, so the
 * label is what marks it. */
function chipNameOf(excluded: Element): Element | null {
  if (excluded.tagName !== "BUTTON" || excluded.matches(NON_TEXT_SELECTOR)) return null;
  if (excluded.parentElement?.matches(CHIP_LABEL_SELECTOR)) return excluded;
  for (const child of excluded.childNodes) {
    if (child.nodeType === 1 && (child as Element).matches(CHIP_LABEL_SELECTOR)) {
      return child as Element;
    }
  }
  return null;
}

function textStreamBuilder() {
  const parts: string[] = [];
  const stream: TextStream = { text: "", chunks: [], hasChipNames: false };
  let length = 0;
  return {
    append(node: Text | Element, text: string, separated: boolean, chipName: boolean) {
      if (separated && length > 0) {
        parts.push("\n");
        length += 1;
      }
      stream.chunks.push({ node, start: length, end: length + text.length, separated, chipName });
      stream.hasChipNames ||= chipName;
      parts.push(text);
      length += text.length;
    },
    finish(): TextStream {
      stream.text = parts.join("");
      return stream;
    },
  };
}

function readAssistantText(root: HTMLElement): TextStream {
  const builder = textStreamBuilder();
  let separator = false;

  const append = (node: Text | Element, text: string, chipName: boolean) => {
    builder.append(node, text, separator, chipName);
    separator = false;
  };

  const visit = (node: Node, chipName: boolean) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length > 0) append(text, text.data, chipName);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) {
      const name = chipNameOf(element);
      if (name !== null) for (const child of name.childNodes) visit(child, true);
      return;
    }
    // A chip's name is inline, and blocks inside it must not move the breaks of the text around it.
    const block = !chipName && element.matches(BLOCK_SELECTOR);
    if (block || (!chipName && element.tagName === "BR")) separator = true;
    if (element.matches("[data-markdown-math]")) {
      append(element, element.getAttribute("data-markdown-copy")?.trim() ?? "", chipName);
    } else {
      for (const child of element.childNodes) visit(child, chipName);
    }
    if (block) separator = true;
  };

  visit(root, false);
  return builder.finish();
}

/** The text as quotes read it before they kept chip names, rebuilt without walking the DOM again. */
function withoutChipNames(stream: TextStream): TextStream {
  const builder = textStreamBuilder();
  let separator = false;
  for (const chunk of stream.chunks) {
    separator ||= chunk.separated;
    if (chunk.chipName) continue;
    builder.append(chunk.node, stream.text.slice(chunk.start, chunk.end), separator, false);
    separator = false;
  }
  return builder.finish();
}

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const excluded = element?.closest(EXCLUDED_SELECTOR) ?? null;
  if (excluded === null || !chipNameOf(excluded)?.contains(node)) return excluded;
  return excluded.parentElement === null ? null : excludedAncestor(excluded.parentElement);
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  if (
    range.collapsed ||
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    excludedAncestor(range.startContainer) !== null ||
    excludedAncestor(range.endContainer) !== null
  ) {
    return false;
  }
  return true;
}

function isUnselectable(text: Text): boolean {
  const element = mathWrapperOf(text.parentElement) ?? text.parentElement;
  if (element?.closest(MARKDOWN_CHROME_SELECTOR)) return true;
  const view = element?.ownerDocument?.defaultView;
  return !!element && !!view && view.getComputedStyle(element).userSelect === "none";
}

function selectedTextBoundary(range: Range, node: Node, last: boolean): Text | null {
  if (!range.intersectsNode(node)) return null;
  if (node.nodeType === 3) {
    const text = node as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    // Triple-click ranges include unselected text from unselectable rows and the next response.
    return start < end && !isUnselectable(text) ? text : null;
  }
  for (
    let child = last ? node.lastChild : node.firstChild;
    child !== null;
    child = last ? child.previousSibling : child.nextSibling
  ) {
    const boundary = selectedTextBoundary(range, child, last);
    if (boundary !== null) return boundary;
  }
  return null;
}

export function captureAssistantTextSelection(
  viewport: HTMLElement,
  selection: Selection | null,
): { source: HTMLElement; selector: AssistantTextSelector; range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0).cloneRange();
  const first = selectedTextBoundary(range, range.commonAncestorContainer, false);
  const last = selectedTextBoundary(range, range.commonAncestorContainer, true);
  if (first === null || last === null) return null;
  const source = first.parentElement?.closest<HTMLElement>("[data-assistant-citation-source]");
  if (!source || !viewport.contains(source)) return null;

  // Paragraph selection can end at the next block's offset 0 or a parent
  // boundary. Validate the text actually selected, not that empty endpoint.
  // An endpoint inside a formula's glyphs takes in the whole formula.
  const startFormula = mathWrapperOf(first.parentElement);
  const endFormula = mathWrapperOf(last.parentElement);
  if (startFormula) range.setStartBefore(startFormula);
  else range.setStart(first, first === range.startContainer ? range.startOffset : 0);
  if (endFormula) range.setEndAfter(endFormula);
  else range.setEnd(last, last === range.endContainer ? range.endOffset : last.length);
  if (!isUsableRange(source, range)) return null;

  const stream = readAssistantText(source);
  let rawStart: number | null = null;
  let rawEnd = 0;
  for (const chunk of stream.chunks) {
    if (!range.intersectsNode(chunk.node)) continue;
    const start = range.startContainer === chunk.node ? range.startOffset : 0;
    const end = range.endContainer === chunk.node ? range.endOffset : chunk.end - chunk.start;
    if (start === end) continue;
    rawStart ??= chunk.start + start;
    rawEnd = chunk.start + end;
  }
  if (rawStart === null) return null;
  const selector = createAssistantTextSelector(stream.text, rawStart, rawEnd);
  return selector === null ? null : { source, selector, range };
}

/** How much of a response a reply carries: enough to recognise it, not to resend it. */
const RESPONSE_OPENING_LENGTH = 300;

/** The opening of a response. Falls back to the raw text when the source is virtualized away or
 * renders no text, as in an image-only response. */
export function captureAssistantMessageOpening(
  source: HTMLElement | null,
  fallbackText: string,
): AssistantTextSelector | null {
  const rendered = source ? readAssistantText(source).text : "";
  const text = rendered.trim() ? rendered : fallbackText;
  const rawStart = text.length - text.trimStart().length;
  let rawEnd = Math.min(text.trimEnd().length, rawStart + RESPONSE_OPENING_LENGTH);
  if (splitsSurrogatePair(text, rawEnd)) rawEnd -= 1;
  return createAssistantTextSelector(text, rawStart, rawEnd);
}

function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

/** A context shorter than its limit was cut off by the end of the reply, and an empty one fits
 * anywhere: a quote that ended the reply is at its saved place only if it still ends it. */
function isAtSavedPlace(
  text: string,
  match: { start: number; end: number },
  selector: AssistantTextSelector,
): boolean {
  if (match.start !== selector.start) return false;
  // One short of the limit is a context that stopped before a surrogate pair.
  if (selector.suffix.length >= ASSISTANT_CITATION_CONTEXT_LENGTH - 1) return true;
  return rawTextOffset(text, match.end + selector.suffix.length) === text.length;
}

export function resolveAssistantCitationRange(
  root: HTMLElement,
  selector: AssistantTextSelector,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  let stream = readAssistantText(root);
  let match = findAssistantCitationText(stream.text, selector);
  // A quote saved before chip names were kept counts its place and context without them, and only
  // a quote that is not at its saved place here is tried in that earlier reading.
  if (stream.hasChipNames && (match === null || !isAtSavedPlace(stream.text, match, selector))) {
    const earlier = withoutChipNames(stream);
    const earlierMatch = findAssistantCitationText(earlier.text, selector);
    if (earlierMatch !== null && (match === null || earlierMatch.start === selector.start)) {
      stream = earlier;
      match = earlierMatch;
    }
  }
  if (match === null) return null;

  const start = rawTextOffset(stream.text, match.start);
  const end = rawTextOffset(stream.text, match.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  const last = stream.chunks.findLast((chunk) => chunk.start < end);
  if (first === undefined || last === undefined) return null;

  const range = root.ownerDocument.createRange();
  // A match that touches a formula covers the formula as rendered.
  if (isText(first.node)) range.setStart(first.node, Math.max(0, start - first.start));
  else range.setStartBefore(first.node);
  if (isText(last.node)) range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  else range.setEndAfter(last.node);
  return isUsableRange(root, range) ? range : null;
}
