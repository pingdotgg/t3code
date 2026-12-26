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

/** An audio chip's running time, which changes while it plays and is not the reply's text. */
const AUDIO_TIME_SELECTOR = "[data-slot=audio-time]";

/**
 * Quotes saved before chip names were kept read a reply differently: without the name of a chip
 * in a button, and with an audio chip's time. Text that only one reading has is marked with it.
 */
type Reading = "current" | "earlier";

/** A text node, or a whole rendered formula standing for its TeX. */
type TextChunk = {
  node: Text | Element;
  /** Offsets in the stream's text; a chunk of the other reading is empty. */
  start: number;
  end: number;
  text: string;
  /** A block or line break lies between this chunk and the one before it. */
  separated: boolean;
  only: Reading | null;
};
type TextStream = { text: string; chunks: TextChunk[]; readingsDiffer: boolean };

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

function textStreamBuilder(reading: Reading) {
  const parts: string[] = [];
  const stream: TextStream = { text: "", chunks: [], readingsDiffer: false };
  let length = 0;
  let separator = false;
  return {
    separate() {
      separator = true;
    },
    append(node: Text | Element, text: string, only: Reading | null) {
      const read = only === null || only === reading;
      if (read && separator && length > 0) {
        parts.push("\n");
        length += 1;
      }
      const end = read ? length + text.length : length;
      stream.chunks.push({ node, start: length, end, text, separated: separator, only });
      stream.readingsDiffer ||= only !== null;
      if (!read) return;
      separator = false;
      parts.push(text);
      length = end;
    },
    finish(): TextStream {
      stream.text = parts.join("");
      return stream;
    },
  };
}

function readAssistantText(root: HTMLElement): TextStream {
  const builder = textStreamBuilder("current");

  const visit = (node: Node, only: Reading | null) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length > 0) builder.append(text, text.data, only);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) {
      const name = chipNameOf(element);
      if (name !== null) for (const child of name.childNodes) visit(child, "current");
      return;
    }
    // A chip's name is inline, and blocks inside it must not move the breaks of the text around it.
    const inline = only === "current";
    const block = !inline && element.matches(BLOCK_SELECTOR);
    if (block || (!inline && element.tagName === "BR")) builder.separate();
    if (element.matches("[data-markdown-math]")) {
      builder.append(element, element.getAttribute("data-markdown-copy")?.trim() ?? "", only);
    } else {
      const within = only ?? (element.matches(AUDIO_TIME_SELECTOR) ? "earlier" : null);
      for (const child of element.childNodes) visit(child, within);
    }
    if (block) builder.separate();
  };

  visit(root, null);
  return builder.finish();
}

/** The reply as quotes read it before they kept chip names, rebuilt without walking the DOM again. */
function earlierReading(stream: TextStream): TextStream {
  const builder = textStreamBuilder("earlier");
  for (const chunk of stream.chunks) {
    if (chunk.separated) builder.separate();
    builder.append(chunk.node, chunk.text, chunk.only);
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
  if (element?.closest(`${MARKDOWN_CHROME_SELECTOR}, ${AUDIO_TIME_SELECTOR}`)) return true;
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
    if (chunk.start === chunk.end || !range.intersectsNode(chunk.node)) continue;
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

/** Where normalized offsets, given in ascending order, lie in the text, found in one pass. */
function rawTextOffsets(text: string, normalizedOffsets: readonly number[]): number[] {
  const raw: number[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    while (raw.length < normalizedOffsets.length) {
      const wanted = normalizedOffsets[raw.length]!;
      if (wanted > offset + length) break;
      raw.push(match.index + (whitespace && wanted > offset ? match[0].length : wanted - offset));
    }
    if (raw.length === normalizedOffsets.length) return raw;
    offset += length;
  }
  while (raw.length < normalizedOffsets.length) raw.push(text.length);
  return raw;
}

function locateAssistantCitation(stream: TextStream, selector: AssistantTextSelector) {
  const match = findAssistantCitationText(stream.text, selector);
  if (match === null) return null;
  const [contextStart, start, end, contextEnd] = rawTextOffsets(stream.text, [
    Math.max(0, match.start - selector.prefix.length),
    match.start,
    match.end,
    match.end + selector.suffix.length,
  ]) as [number, number, number, number];
  return {
    start,
    end,
    // A context shorter than its limit was cut off by the end of the reply, and an empty one fits
    // anywhere: a quote that ended the reply is at its saved place only if it still ends it. One
    // short of the limit is a context that stopped before a surrogate pair.
    atSavedPlace:
      match.start === selector.start &&
      (selector.suffix.length >= ASSISTANT_CITATION_CONTEXT_LENGTH - 1 ||
        contextEnd === stream.text.length),
    /** The quote or its context holds text the other reading lacks, so that one may fit as well. */
    readingsDiffer:
      stream.readingsDiffer &&
      stream.chunks.some(
        (chunk) =>
          chunk.only !== null &&
          (chunk.start === chunk.end
            ? chunk.start >= contextStart && chunk.start <= contextEnd
            : chunk.start < contextEnd && chunk.end > contextStart),
      ),
  };
}

export function resolveAssistantCitationRange(
  root: HTMLElement,
  selector: AssistantTextSelector,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  let stream = readAssistantText(root);
  let found = locateAssistantCitation(stream, selector);
  // A quote saved in the earlier reading counts its place and context in it. Where the readings
  // differ it is tried for a quote that is not at its saved place, and for one whose words and
  // context differ between them: a saved selector does not say which reading it is from, so a
  // quote at its saved place in both is taken to be an earlier one.
  if (stream.readingsDiffer && (found === null || !found.atSavedPlace || found.readingsDiffer)) {
    const earlier = earlierReading(stream);
    const earlierFound = locateAssistantCitation(earlier, selector);
    if (earlierFound !== null && (found === null || earlierFound.atSavedPlace)) {
      stream = earlier;
      found = earlierFound;
    }
  }
  if (found === null) return null;

  const { start, end } = found;
  const read = (chunk: TextChunk) => chunk.end > chunk.start || chunk.text.length === 0;
  const first = stream.chunks.find((chunk) => read(chunk) && chunk.end > start);
  const last = stream.chunks.findLast((chunk) => read(chunk) && chunk.start < end);
  if (first === undefined || last === undefined) return null;

  const range = root.ownerDocument.createRange();
  // A match that touches a formula covers the formula as rendered.
  if (isText(first.node)) range.setStart(first.node, Math.max(0, start - first.start));
  else range.setStartBefore(first.node);
  if (isText(last.node)) range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  else range.setEndAfter(last.node);
  return isUsableRange(root, range) ? range : null;
}
