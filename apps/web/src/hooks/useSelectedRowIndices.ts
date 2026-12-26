import { useEffect, useState } from "react";
import { flushSync } from "react-dom";

import { useStableCallback } from "./useStableCallback";

const ROWS_PER_FRAME = 4;

/**
 * Indices of the rows a virtualized list must keep mounted for the native selection. An unmounted
 * end moves the selection onto other rows, and an unmounted row in between is missing from a copy.
 * `attribute` holds each mounted row's id.
 */
export function useSelectedRowIndices<Row>({
  container,
  attribute,
  rows,
  rowId,
}: {
  readonly container: HTMLElement | null;
  readonly attribute: string;
  readonly rows: ReadonlyArray<Row>;
  readonly rowId: (row: Row, index: number) => string;
}): number[] {
  const [rowIds, setRowIds] = useState<ReadonlyArray<string>>([]);
  const indices = indicesOfRows(rows, rowId, rowIds);
  const hasGaps = indices.length > 0 && indices.at(-1)! - indices[0]! >= indices.length;
  const fillGaps = useStableCallback((limit: number) =>
    setRowIds((current) => withGapRows(rows, rowId, current, limit)),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange to track which rows a native selection covers
  useEffect(() => {
    if (!container) return;
    // A thread pop-out shows the list in another window than the one running this code.
    const { ownerDocument } = container;
    const update = () => {
      const selection = ownerDocument.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      const next: string[] = [];
      if (range?.intersectsNode(container)) {
        for (const row of container.querySelectorAll(`[${attribute}]`)) {
          const id = row.getAttribute(attribute);
          if (id && range.intersectsNode(row)) next.push(id);
        }
      }
      setRowIds((current) =>
        current.length === next.length && current.every((id, i) => id === next[i]) ? current : next,
      );
    };
    ownerDocument.addEventListener("selectionchange", update);
    return () => {
      ownerDocument.removeEventListener("selectionchange", update);
      setRowIds([]);
    };
  }, [attribute, container]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the rest of a long selection across animation frames, or all of it before the browser reads it for a copy
  useEffect(() => {
    const view = container?.ownerDocument.defaultView;
    if (!view || !hasGaps) return;
    const fill = (limit: number) => {
      const selection = view.document.getSelection();
      if (!selection) return;
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
      flushSync(() => fillGaps(limit));
      // LegendList sorts its rows in the DOM, and moving the row at an end drops that end.
      if (
        anchorNode?.isConnected &&
        focusNode?.isConnected &&
        (selection.anchorNode !== anchorNode ||
          selection.anchorOffset !== anchorOffset ||
          selection.focusNode !== focusNode ||
          selection.focusOffset !== focusOffset)
      ) {
        selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      }
    };
    let frame = view.requestAnimationFrame(function fillFrame() {
      frame = view.requestAnimationFrame(fillFrame);
      fill(ROWS_PER_FRAME);
    });
    const fillForCopy = () => fill(Infinity);
    view.document.addEventListener("copy", fillForCopy, true);
    return () => {
      view.cancelAnimationFrame(frame);
      view.document.removeEventListener("copy", fillForCopy, true);
    };
  }, [container, fillGaps, hasGaps]);

  return indices;
}

function indicesOfRows<Row>(
  rows: ReadonlyArray<Row>,
  rowId: (row: Row, index: number) => string,
  rowIds: ReadonlyArray<string>,
): number[] {
  if (rowIds.length === 0) return [];
  const wanted = new Set(rowIds);
  return rows.flatMap((row, index) => (wanted.has(rowId(row, index)) ? [index] : []));
}

function withGapRows<Row>(
  rows: ReadonlyArray<Row>,
  rowId: (row: Row, index: number) => string,
  rowIds: ReadonlyArray<string>,
  limit: number,
): ReadonlyArray<string> {
  const indices = indicesOfRows(rows, rowId, rowIds);
  const first = indices[0];
  const last = indices.at(-1);
  if (first === undefined || last === undefined) return rowIds;
  const mounted = new Set(indices);
  const next: string[] = [];
  let added = 0;
  for (let index = first; index <= last; index += 1) {
    if (!mounted.has(index)) {
      if (added === limit) continue;
      added += 1;
    }
    next.push(rowId(rows[index]!, index));
  }
  return added === 0 ? rowIds : next;
}
