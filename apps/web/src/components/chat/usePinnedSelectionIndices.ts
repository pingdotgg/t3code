import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { timelineRowSpanIndices } from "./MessagesTimeline.logic";

// Mounting a longer span in one commit freezes the page, so it mounts in steps.
const MAX_ROWS_PINNED_AT_ONCE = 200;
const PIN_STEP = 20;

let mountingForCopy = false;
/** Whether this render has to put its text in the DOM at once, for a copy that is under way. */
export const isMountingForCopy = () => mountingForCopy;

/** The rows a list keeps mounted for the text selection that covers `rowIds`. */
export function usePinnedSelectionIndices(
  rows: ReadonlyArray<{ readonly id: string }>,
  rowIds: ReadonlyArray<string>,
): number[] {
  const view = useOwnerWindow();
  const [pinned, setPinned] = useState(1);
  const span = timelineRowSpanIndices(rows, rowIds);
  const stepped = span.length > MAX_ROWS_PINNED_AT_ONCE;
  if (!stepped && pinned > 1) setPinned(1);
  const pendingLength = stepped && pinned < span.length ? span.length : 0;
  const pending = pendingLength > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- yields to the browser between steps
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setPinned(pinned + PIN_STEP), 16);
    return () => clearTimeout(timer);
  }, [pending, pinned]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document copy while a long selection has unmounted rows
  useEffect(() => {
    if (pendingLength === 0) return;
    const { document } = view;
    // The browser reads the selection after the listeners, so the rest has to be mounted by then.
    const mountRest = () => {
      // Copy buttons select a temporary field, which leaves the document's selection collapsed.
      if (document.getSelection()?.isCollapsed !== false) return;
      mountingForCopy = true;
      flushSync(() => setPinned(pendingLength));
      mountingForCopy = false;
    };
    document.addEventListener("copy", mountRest, true);
    return () => document.removeEventListener("copy", mountRest, true);
  }, [view, pendingLength]);
  return pending ? [span[0]!, ...span.slice(-pinned)] : span;
}
