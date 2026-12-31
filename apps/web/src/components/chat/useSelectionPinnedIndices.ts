import { useEffect, useState } from "react";
import { flushSync } from "react-dom";

import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import {
  isLongTimelineRowSpan,
  timelineRowSpan,
  timelineRowSpanIndices,
} from "./MessagesTimeline.logic";

/**
 * The indices a list keeps mounted for the text selection. A long selection keeps only its two
 * ends, and mounts the rows between them when it is copied, since the browser copies mounted text.
 */
export function useSelectionPinnedIndices(
  rows: ReadonlyArray<{ readonly id: string }>,
  selectedRowIds: ReadonlyArray<string>,
): number[] {
  const ownerDocument = useOwnerWindow().document;
  const span = timelineRowSpan(rows, selectedRowIds);
  const firstId = span === null ? null : rows[span.first]!.id;
  const lastId = span === null ? null : rows[span.last]!.id;
  const [copied, setCopied] = useState<{ firstId: string | null; lastId: string | null } | null>(
    null,
  );
  // Copied rows stay mounted for the next copy until the selection moves to other rows.
  const isCopied = copied !== null && copied.firstId === firstId && copied.lastId === lastId;
  if (copied !== null && !isCopied) setCopied(null);
  const awaitsCopy = isLongTimelineRowSpan(span) && !isCopied;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the document's copy event while a long selection has unmounted rows
  useEffect(() => {
    if (!awaitsCopy) return;
    const mountSpan = (event: ClipboardEvent) => {
      // A text field copies its own selection, which leaves the document's untouched.
      if (isElementOfAnyWindow(event.target) && event.target.closest("input, textarea")) return;
      // The browser reads the selected text right after this event.
      flushSync(() => setCopied({ firstId, lastId }));
    };
    ownerDocument.addEventListener("copy", mountSpan, true);
    return () => ownerDocument.removeEventListener("copy", mountSpan, true);
  }, [awaitsCopy, firstId, lastId, ownerDocument]);
  return timelineRowSpanIndices(span, isCopied);
}
