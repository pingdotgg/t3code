import { useEffect, useState } from "react";
import { flushSync } from "react-dom";

import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import {
  isLongTimelineRowSpan,
  timelineRowSpan,
  timelineRowSpanIndices,
} from "./MessagesTimeline.logic";

const longSpans = new Set<{ readonly ownerDocument: Document; readonly mount: () => void }>();

/**
 * Mounts the rows inside a long selection in `ownerDocument`. The browser gives only mounted
 * text, so call this before reading the selection's text.
 */
export function mountSelectedTimelineRows(ownerDocument: Document) {
  for (const span of longSpans) if (span.ownerDocument === ownerDocument) span.mount();
}

// A text field copies or drags its own selection, which leaves the document's untouched.
function isInTextField(target: EventTarget | null) {
  const element = isElementOfAnyWindow(target) ? target : (target as Node | null)?.parentElement;
  return Boolean(element?.closest("input, textarea"));
}

/**
 * The indices a list keeps mounted for the text selection. A long selection keeps only its two
 * ends, and mounts the rows between them when its text is read: on copy, on drag, or by
 * `mountSelectedTimelineRows`.
 */
export function useSelectionPinnedIndices(
  rows: ReadonlyArray<{ readonly id: string }>,
  selectedRowIds: ReadonlyArray<string>,
): number[] {
  const ownerDocument = useOwnerWindow().document;
  const span = timelineRowSpan(rows, selectedRowIds);
  const firstId = span === null ? null : rows[span.first]!.id;
  const lastId = span === null ? null : rows[span.last]!.id;
  const [mounted, setMounted] = useState<{ firstId: string | null; lastId: string | null } | null>(
    null,
  );
  // Mounted rows stay for the next read until the selection moves to other rows.
  const isMounted = mounted !== null && mounted.firstId === firstId && mounted.lastId === lastId;
  if (mounted !== null && !isMounted) setMounted(null);
  const awaitsRead = isLongTimelineRowSpan(span) && !isMounted;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the document's copy and drag events while a long selection has unmounted rows
  useEffect(() => {
    if (!awaitsRead) return;
    // The browser reads the selected text right after a copy event.
    const mount = () => flushSync(() => setMounted({ firstId, lastId }));
    const longSpan = { ownerDocument, mount };
    longSpans.add(longSpan);
    const onCopy = (event: ClipboardEvent) => {
      if (!isInTextField(event.target)) mount();
    };
    const onDragStart = (event: DragEvent) => {
      const selection = ownerDocument.getSelection();
      const target = event.target as Node | null;
      if (!event.dataTransfer || !selection || selection.isCollapsed || !target) return;
      if (isInTextField(target) || !selection.containsNode(target, true)) return;
      mountSelectedTimelineRows(ownerDocument);
      // The browser filled the drag with the mounted text before this event.
      const html = ownerDocument.createElement("div");
      html.append(selection.getRangeAt(0).cloneContents());
      event.dataTransfer.setData("text/plain", selection.toString());
      event.dataTransfer.setData("text/html", html.innerHTML);
    };
    ownerDocument.addEventListener("copy", onCopy, true);
    ownerDocument.addEventListener("dragstart", onDragStart, true);
    return () => {
      longSpans.delete(longSpan);
      ownerDocument.removeEventListener("copy", onCopy, true);
      ownerDocument.removeEventListener("dragstart", onDragStart, true);
    };
  }, [awaitsRead, firstId, lastId, ownerDocument]);
  return timelineRowSpanIndices(span, isMounted);
}
