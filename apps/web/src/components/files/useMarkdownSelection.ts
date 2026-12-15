import { joinMarkdownChunks, type MarkdownChunk } from "@t3tools/shared/markdownChunks";
import { useRef, useState, type ClipboardEvent } from "react";

import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { serializeRenderedMarkdownFragment } from "~/markdown-clipboard";

function selectionRow(container: HTMLElement, node: Node) {
  if (!container.contains(node)) return null;
  const element = isElementOfAnyWindow(node) ? node : node.parentElement;
  return element?.closest<HTMLElement>("[data-markdown-find-row]") ?? null;
}

export function useMarkdownSelection(chunks: readonly MarkdownChunk[]) {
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
      if (doc.activeElement?.matches("input, textarea, [contenteditable=true]")) return;
      event.preventDefault();
      doc.getSelection()?.selectAllChildren(container);
    };

    let pressed = false;
    let anchor: { node: Node; offset: number } | undefined;
    const press = (event: PointerEvent) => {
      pressed = event.button === 0 && event.pointerType === "mouse";
      anchor = undefined;
    };

    const update = () => {
      const selection = doc.getSelection();
      if (!selection) return;
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
      const last = focusNode && selectionRow(container, focusNode);
      // Chromium can reset the drag origin when the list reorders its DOM rows.
      if (pressed && anchorNode && focusNode && last) {
        if (!anchor && !selection.isCollapsed && selectionRow(container, anchorNode)) {
          anchor = { node: anchorNode, offset: anchorOffset };
        }
        if (
          anchor &&
          container.contains(anchor.node) &&
          (anchorNode !== anchor.node || anchorOffset !== anchor.offset)
        ) {
          selection.setBaseAndExtent(anchor.node, anchor.offset, focusNode, focusOffset);
        }
      }
      // Only pin the endpoints. A drag can span thousands of unmounted pieces.
      const origin = anchor?.node ?? (selection.isCollapsed ? null : anchorNode);
      const first = origin && selectionRow(container, origin);
      const next = first ? [Number(first.dataset.markdownFindRow)] : [];
      if (first && last && first !== last) next.push(Number(last.dataset.markdownFindRow));
      setIndices((prev) =>
        prev.length === next.length && prev.every((value, i) => value === next[i]) ? prev : next,
      );
    };

    const release = () => {
      if (!pressed) return;
      update();
      pressed = false;
      anchor = undefined;
    };

    container.addEventListener("pointerdown", press);
    doc.addEventListener("pointerup", release, true);
    doc.addEventListener("pointercancel", release, true);
    doc.addEventListener("selectstart", selectAll);
    doc.addEventListener("selectionchange", update);
    return () => {
      container.removeEventListener("pointerdown", press);
      doc.removeEventListener("pointerup", release, true);
      doc.removeEventListener("pointercancel", release, true);
      doc.removeEventListener("selectstart", selectAll);
      doc.removeEventListener("selectionchange", update);
      containerRef.current = null;
      setIndices([]);
    };
  };

  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
    const text = selectedMarkdown(event.currentTarget, selection.getRangeAt(0), chunks);
    if (text === undefined) return;
    event.preventDefault();
    // A rendered piece's own handler already wrote just its part.
    event.clipboardData.clearData();
    event.clipboardData.setData("text/plain", text);
  };
  return { attach, containerRef, pinnedIndices: indices, copySelection };
}

function selectedMarkdown(container: HTMLElement, range: Range, chunks: readonly MarkdownChunk[]) {
  if (
    range.startContainer === container &&
    range.endContainer === container &&
    range.startOffset === 0 &&
    range.endOffset === container.childNodes.length
  ) {
    return joinMarkdownChunks(chunks);
  }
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
  return [
    serializeRenderedMarkdownFragment(head.cloneContents()),
    joinMarkdownChunks(chunks.slice(start + 1, end)).trimEnd(),
    serializeRenderedMarkdownFragment(tail.cloneContents()),
  ]
    .filter(Boolean)
    .join("\n\n");
}
