import type { PastedSecretParts } from "@t3tools/shared/pastedSecretReferences";
import type { ClipboardEvent } from "react";

import { SavedSecretChip } from "./SavedSecretChip";

/**
 * An answer's text with each saved key drawn as the chip a sent message shows for it. `copies`
 * is for text that can be selected: its keys then copy as their file references.
 */
export function AnswerSecretText(props: { parts: PastedSecretParts; copies?: boolean }) {
  return props.parts.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : props.copies ? (
      // oxlint-disable-next-line react/no-array-index-key -- parts of one stored answer never reorder
      <span key={index} data-answer-secret={part.reference}>
        <SavedSecretChip name={part.name} copyMarkdown={part.reference} />
      </span>
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- parts of one stored answer never reorder
      <SavedSecretChip key={index} name={part.name} />
    ),
  );
}

/**
 * Copies a selection holding an answer's saved key with the key's file reference where its name
 * shows, as the stored answer reads. A selection may start in any row and the browser sends
 * `copy` to that row alone, so the timeline listens. Any other copy stays the browser's own.
 */
export function copyAnswerSecretReferences(event: ClipboardEvent<HTMLElement>) {
  if (event.defaultPrevented) return;
  const ownerDocument = event.currentTarget.ownerDocument;
  const selection = ownerDocument.getSelection();
  if (!selection || selection.isCollapsed) return;
  const keys = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-answer-secret]"),
    // A collapsed answer stays mounted while find is open, and its text is not copied.
  ).filter((key) => selection.containsNode(key, true) && key.getClientRects().length > 0);
  if (keys.length === 0) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const ranges = Array.from({ length: selection.rangeCount }, (_, index) =>
    selection.getRangeAt(index).cloneRange(),
  );
  // Only a selection reads text as the browser copies it, with line breaks between blocks and
  // without unselectable text, so each stretch between two keys is read through it.
  const shown = (range: Range) => {
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  };
  let text = "";
  for (const range of ranges) {
    const rest = range.cloneRange();
    for (const key of keys) {
      if (!range.intersectsNode(key)) continue;
      const before = rest.cloneRange();
      before.setEndBefore(key);
      text += shown(before) + key.dataset.answerSecret;
      rest.setStartAfter(key);
    }
    text += shown(rest);
  }
  selection.removeAllRanges();
  if (ranges.length === 1 && anchorNode && focusNode) {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  } else {
    for (const range of ranges) selection.addRange(range);
  }
  event.preventDefault();
  event.clipboardData.setData("text/plain", text);
  event.clipboardData.setData(
    "text/html",
    ranges.map((range) => selectedHtml(range, ownerDocument)).join(""),
  );
}

const COPY_SKIP = "data-answer-copy-skip";

/**
 * A range as the HTML a rich paste takes: links and formatting kept, each key as its reference,
 * and nothing a native copy leaves out (hidden answers, text that cannot be selected).
 */
function selectedHtml(range: Range, ownerDocument: Document) {
  const copied = ownerDocument.createElement("div");
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const within = root?.closest("[data-answer-secret]");
  if (within) {
    copied.textContent = within.getAttribute("data-answer-secret");
    return copied.innerHTML;
  }
  // A clone carries no styles, so what it must leave out is marked in the page while it is made.
  const skipped: Element[] = [];
  const view = ownerDocument.defaultView;
  const walker = ownerDocument.createTreeWalker(root ?? ownerDocument.body, 1, (node) => {
    const element = node as Element;
    if (!range.intersectsNode(element)) return 2;
    const style = view?.getComputedStyle(element);
    const hidden = style?.display === "none";
    if (hidden || style?.userSelect === "none") {
      skipped.push(element);
      element.setAttribute(COPY_SKIP, hidden ? "all" : "text");
    }
    return hidden ? 2 : 3;
  });
  while (walker.nextNode());
  copied.append(range.cloneContents());
  for (const element of skipped) element.removeAttribute(COPY_SKIP);
  for (const element of copied.querySelectorAll(`[${COPY_SKIP}]`)) {
    if (element.getAttribute(COPY_SKIP) === "all") {
      element.remove();
      continue;
    }
    element.removeAttribute(COPY_SKIP);
    // Selectable text inside unselectable text is still copied, so only its own text goes.
    for (const child of Array.from(element.childNodes)) {
      if (child.nodeType === 3 || (child instanceof Element && child.matches("svg, img"))) {
        child.remove();
      }
    }
  }
  for (const key of copied.querySelectorAll("[data-answer-secret]")) {
    key.replaceWith(key.getAttribute("data-answer-secret") ?? "");
  }
  // A pasted link must not depend on this page's address.
  for (const link of copied.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    link.setAttribute("href", link.href);
  }
  return copied.innerHTML;
}
