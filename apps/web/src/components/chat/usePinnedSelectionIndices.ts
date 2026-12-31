import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { timelineRowSpanIndices } from "./MessagesTimeline.logic";

// Mounting a longer span freezes the page, so it waits until the selection is copied.
const MAX_PINNED_SELECTION_ROWS = 200;

/** The rows a list keeps mounted for the text selection that covers `rowIds`. */
export function usePinnedSelectionIndices(
  rows: ReadonlyArray<{ readonly id: string }>,
  rowIds: ReadonlyArray<string>,
): number[] {
  const view = useOwnerWindow();
  const [copying, setCopying] = useState(false);
  const span = timelineRowSpanIndices(rows, rowIds);
  const capped = span.length > MAX_PINNED_SELECTION_ROWS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document copy while a long selection has unmounted rows
  useEffect(() => {
    if (!capped) return;
    const { document } = view;
    // The browser reads the selection after the listeners, so every selected row has to be in the
    // DOM by then. A timer releases them: React would flush a plain update before the read.
    const mountForCopy = () => {
      // Copy buttons select a temporary field, which leaves the document's selection collapsed.
      if (document.getSelection()?.isCollapsed !== false) return;
      flushSync(() => setCopying(true));
      setTimeout(() => setCopying(false), 0);
    };
    document.addEventListener("copy", mountForCopy, true);
    return () => document.removeEventListener("copy", mountForCopy, true);
  }, [view, capped]);
  return capped && !copying ? [span[0]!, span.at(-1)!] : span;
}
