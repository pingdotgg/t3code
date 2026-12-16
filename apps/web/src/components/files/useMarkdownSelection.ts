import { useRef, useState, type ClipboardEvent } from "react";

import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { renderedMarkdownRangeHtml, serializeRenderedMarkdownRange } from "~/markdown-clipboard";

function selectionRow(container: HTMLElement, node: Node) {
  if (!container.contains(node)) return null;
  const element = isElementOfAnyWindow(node) ? node : node.parentElement;
  return element?.closest<HTMLElement>("[data-markdown-find-row]") ?? null;
}

function caretAtPoint(doc: Document, x: number, y: number) {
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) return position;
  const range = doc.caretRangeFromPoint?.(x, y);
  return range && { offsetNode: range.startContainer, offset: range.startOffset };
}

function edgeCaret(container: HTMLElement, event: MouseEvent) {
  const rect = container.getBoundingClientRect();
  const x = Math.min(rect.right - 1, Math.max(rect.left + 1, event.clientX));
  const y = Math.min(rect.bottom - 1, Math.max(rect.top + 1, event.clientY));
  const doc = container.ownerDocument;
  const caret = caretAtPoint(doc, x, y);
  if (caret && selectionRow(container, caret.offsetNode)) return caret;

  // Gutter and padding hits can miss the text. Pinned rows may be far outside the viewport.
  const rows = Array.from(container.querySelectorAll("[data-markdown-find-row]"));
  const visible = (row: Element) => {
    const box = row.getBoundingClientRect();
    return box.bottom > rect.top + 1 && box.top < rect.bottom - 1;
  };
  const above = y < rect.top + rect.height / 2;
  const row = above ? rows.find(visible) : rows.findLast(visible);
  if (!row) return null;
  const box = row.getBoundingClientRect();
  if (above ? box.top >= rect.top : box.bottom <= rect.bottom) {
    return { offsetNode: row, offset: above ? 0 : row.childNodes.length };
  }
  // A clipped row can span many screens. Retry inside its visible area, away from the gutter.
  const column = row.firstElementChild?.getBoundingClientRect() ?? box;
  const insetX = Math.min(column.right - 1, Math.max(column.left + 1, x));
  const insetY = Math.min(box.bottom - 1, Math.max(box.top + 1, y));
  const position = caretAtPoint(doc, insetX, insetY);
  return position && row.contains(position.offsetNode) ? position : null;
}

function outside(container: HTMLElement, { clientX, clientY }: MouseEvent) {
  const rect = container.getBoundingClientRect();
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

// A backward word or paragraph drag starts at the far end of the initial selection.
function extendDrag(selection: Selection, origin: StaticRange, node: Node, offset: number) {
  const range = origin.startContainer.ownerDocument!.createRange();
  range.setStart(origin.startContainer, origin.startOffset);
  range.setEnd(origin.endContainer, origin.endOffset);
  const side = range.comparePoint(node, offset);
  const anchor = side < 0 ? origin.endContainer : origin.startContainer;
  const start = side < 0 ? origin.endOffset : origin.startOffset;
  const focus = side === 0 ? origin.endContainer : node;
  const end = side === 0 ? origin.endOffset : offset;
  if (
    selection.anchorNode === anchor &&
    selection.anchorOffset === start &&
    selection.focusNode === focus &&
    selection.focusOffset === end
  )
    return false;
  selection.setBaseAndExtent(anchor, start, focus, end);
  return true;
}

type CopyGap = (start: number, end: number) => { text: string; html: string | null };

export function useMarkdownSelection(copyAll: (clipboard: DataTransfer) => void, copyGap: CopyGap) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [indices, setIndices] = useState<number[]>([]);
  const attach = (container: HTMLDivElement) => {
    containerRef.current = container;
    const doc = container.ownerDocument;
    // Chromium's native Select All starts at the body, bypassing the preview's key handler.
    const selectAll = (event: Event) => {
      if (
        event.defaultPrevented ||
        event.target !== doc.body ||
        !container.contains(doc.activeElement)
      )
        return;
      const active = doc.activeElement;
      if (
        active?.matches('input:not([type="checkbox"]), textarea') ||
        (active && "isContentEditable" in active && active.isContentEditable)
      )
        return;
      event.preventDefault();
      doc.getSelection()?.selectAllChildren(container);
    };

    // Chromium moves a selection boundary onto the parent when LegendList reorders
    // a pinned row. Repair that move before selectionchange reports the lost endpoint.
    let endpoints:
      | { anchorNode: Node; anchorOffset: number; focusNode: Node; focusOffset: number }
      | undefined;
    const moves = new MutationObserver((records) => {
      const selection = doc.getSelection();
      if (!endpoints || !selection) return;
      const { anchorNode, anchorOffset, focusNode, focusOffset } = endpoints;
      if (!container.contains(anchorNode) || !container.contains(focusNode)) return;
      // Several row moves in one batch can also swap the anchor and focus.
      const displaced = records.some(
        (record) =>
          (record.target === selection.anchorNode || record.target === selection.focusNode) &&
          Array.from(record.removedNodes).some(
            (el) => el.contains(anchorNode) || el.contains(focusNode),
          ),
      );
      if (displaced) {
        selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      }
    });
    let drag: { multi: boolean; origin?: StaticRange } | undefined;
    const press = (event: MouseEvent) => {
      drag = undefined;
      if (
        event.button === 0 &&
        isElementOfAnyWindow(event.target) &&
        container.contains(event.target) &&
        !event.target.hasAttribute("data-file-content-focus")
      ) {
        drag = { multi: event.detail > 1 };
      }
    };
    const update = (event?: Event) => {
      const selection = doc.getSelection();
      if (!selection) return;
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
      const anchorRow = anchorNode && selectionRow(container, anchorNode);
      const focusRow = focusNode && selectionRow(container, focusNode);
      if (drag && !drag.origin && anchorRow && anchorNode && focusNode) {
        const range = selection.getRangeAt(0).cloneRange();
        if (!drag.multi) {
          range.setStart(anchorNode, anchorOffset);
          range.collapse(true);
        } else if (!anchorRow.contains(range.endContainer)) {
          // Triple-clicking the last paragraph can include the start of the next virtual row.
          range.setEnd(anchorRow, anchorRow.childNodes.length);
        }
        drag.origin = new StaticRange(range);
      }

      // Chromium can restart an autoscrolling drag in a new row. Keep the original
      // word or paragraph when crossing rows, even when passing over the header.
      const origin = drag?.origin;
      if (
        origin &&
        container.contains(origin.startContainer) &&
        container.contains(origin.endContainer)
      ) {
        if (event && (!focusRow || !focusNode)) return;
        if (
          focusNode &&
          focusRow &&
          (!focusRow.contains(origin.startContainer) || !anchorRow?.contains(origin.startContainer))
        ) {
          if (extendDrag(selection, origin, focusNode, focusOffset)) return;
        }
      }
      const track =
        !selection.isCollapsed || (drag !== undefined && event?.type === "selectionchange");
      if (track && anchorRow && focusRow && anchorNode && focusNode) {
        if (!endpoints) moves.observe(container, { childList: true, subtree: true });
        endpoints = { anchorNode, anchorOffset, focusNode, focusOffset };
      } else if (endpoints) {
        moves.disconnect();
        endpoints = undefined;
      }
      const next = track && anchorRow ? [Number(anchorRow.dataset.markdownFindRow)] : [];
      if (track && focusRow && anchorRow !== focusRow)
        next.push(Number(focusRow.dataset.markdownFindRow));
      setIndices((prev) =>
        prev.length === next.length && prev.every((value, i) => value === next[i]) ? prev : next,
      );
    };

    const release = (event: MouseEvent | FocusEvent) => {
      if (!drag) return;
      const selection = doc.getSelection();
      // A release over the header ends the drag at the nearest visible preview text. Chromium
      // can leave the focus in a mounted row scrolled out of view, so go by where the pointer is.
      if (
        event.type === "mouseup" &&
        "clientX" in event &&
        drag.origin &&
        container.contains(drag.origin.startContainer) &&
        container.contains(drag.origin.endContainer) &&
        selection &&
        (outside(container, event) ||
          !selection.focusNode ||
          !selectionRow(container, selection.focusNode))
      ) {
        const pos = edgeCaret(container, event);
        if (pos) extendDrag(selection, drag.origin, pos.offsetNode, pos.offset);
      }
      update();
      drag = undefined;
    };

    doc.addEventListener("mousedown", press, true);
    doc.addEventListener("mouseup", release, true);
    doc.addEventListener("pointercancel", release, true);
    doc.addEventListener("dragstart", release, true);
    doc.defaultView?.addEventListener("blur", release);
    doc.addEventListener("selectstart", selectAll);
    doc.addEventListener("selectionchange", update);
    return () => {
      moves.disconnect();
      doc.removeEventListener("mousedown", press, true);
      doc.removeEventListener("mouseup", release, true);
      doc.removeEventListener("pointercancel", release, true);
      doc.removeEventListener("dragstart", release, true);
      doc.defaultView?.removeEventListener("blur", release);
      doc.removeEventListener("selectstart", selectAll);
      doc.removeEventListener("selectionchange", update);
      containerRef.current = null;
      setIndices((prev) => (prev.length ? [] : prev));
    };
  };

  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
    const container = event.currentTarget;
    const range = selection.getRangeAt(0);
    if (
      range.startContainer === container &&
      range.endContainer === container &&
      range.startOffset === 0 &&
      range.endOffset === container.childNodes.length
    ) {
      event.preventDefault();
      copyAll(event.clipboardData);
      return;
    }
    const copied = selectedMarkdown(container, range, copyGap);
    if (copied === undefined) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", copied.text);
    if (copied.html !== null) event.clipboardData.setData("text/html", copied.html);
  };
  return { attach, containerRef, pinnedIndices: indices, copySelection };
}

function selectedMarkdown(container: HTMLElement, range: Range, copyGap: CopyGap) {
  const first = selectionRow(container, range.startContainer);
  const last = selectionRow(container, range.endContainer);
  if (!first || !last || first === last) return;
  const start = Number(first.dataset.markdownFindRow);
  const end = Number(last.dataset.markdownFindRow);
  if (end <= start + 1) return;

  // Let the normal rich copy stand when the entire range is mounted.
  const rows = Array.from(container.querySelectorAll("[data-markdown-find-row]"));
  if (rows.indexOf(last) - rows.indexOf(first) === end - start) return;

  const head = range.cloneRange();
  head.setEnd(first, first.childNodes.length);
  const tail = range.cloneRange();
  tail.setStart(last, 0);
  const gap = copyGap(start + 1, end);
  const text = [
    serializeRenderedMarkdownRange(head),
    gap.text,
    serializeRenderedMarkdownRange(tail),
  ]
    .filter(Boolean)
    .join("\n\n");
  // The endpoint rows are mounted; the gap between them renders from source like Select All.
  const html =
    gap.html === null
      ? null
      : `<meta charset="utf-8">${renderedMarkdownRangeHtml(head)}${gap.html}${renderedMarkdownRangeHtml(tail)}`;
  return { text, html };
}
