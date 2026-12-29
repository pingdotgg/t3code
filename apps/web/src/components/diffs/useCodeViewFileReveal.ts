import type {
  CodeViewScrollTarget,
  SelectedLineRange,
  FileDiffMetadata,
  SelectionSide,
} from "@pierre/diffs";
import { useEffect, useReducer, useState } from "react";

interface FileRevealHandle {
  getInstance():
    | {
        getScrollTop?(): number;
        getRenderedItems?(): readonly {
          id: string;
          instance: {
            getDiffForSearch?(): FileDiffMetadata | undefined;
            revealLine?(line: number, side?: SelectionSide): boolean;
            expandHunk?(hunkIndex: number, direction: "up" | "down", lineCount: number): void;
            getLinePosition(
              line: number,
              side?: SelectionSide,
            ): { top: number; height: number } | undefined;
          };
        }[];
      }
    | undefined;
  getItem(id: string): { collapsed?: boolean } | undefined;
  scrollTo(target: CodeViewScrollTarget): void;
}

// Mirrors the viewer's `revealLine`, which reads distances from the edges of the collapsed gap.
function expandPartialDiffToLine(
  diff: FileDiffMetadata,
  line: number,
  expandHunk: (hunkIndex: number, direction: "up" | "down", lineCount: number) => void,
): boolean {
  const { hunks } = diff;
  if (
    hunks.some(
      (hunk) => line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount,
    )
  ) {
    return false;
  }
  const next = hunks.findIndex((hunk) => line < hunk.additionStart);
  const previous = next === -1 ? hunks.at(-1) : hunks[next - 1];
  const fromStart = line - (previous ? previous.additionStart + previous.additionCount : 1) + 1;
  const after = next === -1 ? undefined : hunks[next];
  if (after === undefined) expandHunk(hunks.length, "up", fromStart + REVEAL_CONTEXT_LINES);
  else if (fromStart <= after.additionStart - line) {
    expandHunk(next, "up", fromStart + REVEAL_CONTEXT_LINES);
  } else expandHunk(next, "down", after.additionStart - line + REVEAL_CONTEXT_LINES);
  return true;
}

const REVEAL_CONTEXT_LINES = 10;

/**
 * Scrolls a code view to a file. `attach` is the viewer's ref and `flush` its post-render
 * handler, so a reveal asked before the viewer mounts, or for a file it does not hold yet, is
 * positioned once it does. A reveal belongs to the diff it was asked of, so a viewer remounted for
 * another diff scope, which no longer holds the file, drops it.
 */
export function createCodeViewFileReveal(
  commit?: () => void,
  afterDraw: (run: () => void) => void = (run) => run(),
) {
  let scopeKey: string | null | undefined;
  let viewer: FileRevealHandle | null = null;
  let viewerScopeKey: string | null | undefined;
  let detachedInstance: object | undefined;
  let pending: {
    id: string;
    scopeKey: string | null | undefined;
    range?: SelectedLineRange;
    onPositioned?: () => void;
    positionedFile?: boolean;
    loadingFile?: boolean;
    scrolledFrom?: number | undefined;
  } | null = null;
  let commitsAsked = 0;
  let commitsDone = 0;
  let flushQueued = false;
  const position = () => {
    if (
      pending === null ||
      viewer === null ||
      commitsDone < commitsAsked ||
      pending.scopeKey !== viewerScopeKey
    ) {
      return;
    }
    const item = viewer.getItem(pending.id);
    if (!viewer.getInstance() || item === undefined || item.collapsed === true) return;
    const renderedItems = viewer.getInstance()?.getRenderedItems?.();
    if (pending.range && renderedItems) {
      const rendered = renderedItems.find((entry) => entry.id === pending?.id);
      if (!rendered) {
        if (!pending.positionedFile) {
          pending.positionedFile = true;
          viewer.scrollTo({ type: "item", id: pending.id, align: "start" });
        }
        return;
      }
      const diff = rendered.instance.getDiffForSearch?.();
      const additionLine = (line: number, side: SelectionSide | undefined) => {
        if (side !== "deletions" || !diff) return line;
        const next = diff.hunks.find((hunk) => line < hunk.deletionStart + hunk.deletionCount);
        const last = diff.hunks.at(-1);
        return next
          ? line + next.additionStart - next.deletionStart
          : last
            ? line +
              last.additionStart +
              last.additionCount -
              last.deletionStart -
              last.deletionCount
            : line;
      };
      const { range } = pending;
      const startLine = additionLine(range.start, range.side);
      const endLine = additionLine(range.end, range.endSide ?? range.side);
      // A patch-only diff holds no unchanged lines, and `revealLine` declines to expand it. The
      // viewer's own expander loads the file first, so a line outside every hunk is opened with it.
      if (diff?.isPartial && rendered.instance.expandHunk) {
        // Wait for the file contents the expander asked for.
        if (pending.loadingFile) return;
        const { expandHunk } = rendered.instance;
        // A removed line is always in a hunk, and a deleted file has no contents to load.
        const removed = (line: number, side: SelectionSide | undefined) =>
          side === "deletions" &&
          diff.hunks.some(
            (hunk) => line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount,
          );
        const outside = [
          ...new Set([
            ...(removed(range.start, range.side) ? [] : [startLine]),
            ...(removed(range.end, range.endSide ?? range.side) ? [] : [endLine]),
          ]),
        ];
        const opened = outside.map((line) => expandPartialDiffToLine(diff, line, expandHunk));
        if (opened.some(Boolean)) {
          pending.loadingFile = true;
          return;
        }
      }
      const startExpanded = rendered.instance.revealLine?.(range.start, range.side);
      const endExpanded = rendered.instance.revealLine?.(range.end, range.endSide ?? range.side);
      if (startExpanded || endExpanded) return;
      if (
        !rendered.instance.getLinePosition(range.start, range.side) ||
        !rendered.instance.getLinePosition(range.end, range.endSide ?? range.side)
      )
        return;
    }
    const { id, range, onPositioned } = pending;
    if (range === undefined) {
      pending = null;
      viewer.scrollTo({ type: "item", id, align: "start" });
      onPositioned?.();
      return;
    }
    // Rows are measured as they are drawn, which moves the range again, and the diff's first load
    // can remount the viewer. Repeat until a scroll leaves the view where it was.
    const top = viewer.getInstance()?.getScrollTop?.();
    if ("scrolledFrom" in pending && pending.scrolledFrom === top) {
      pending = null;
      onPositioned?.();
      return;
    }
    pending.scrolledFrom = top;
    viewer.scrollTo({ type: "range", id, range, align: "center" });
    flush();
  };
  const flush = () => {
    if (flushQueued) return;
    flushQueued = true;
    afterDraw(() => {
      flushQueued = false;
      position();
    });
  };
  return {
    setScope(nextScopeKey: string | null | undefined) {
      scopeKey = nextScopeKey;
      if (pending !== null && pending.scopeKey !== nextScopeKey) {
        pending = null;
      }
    },
    attach(next: FileRevealHandle | null) {
      // The viewer rebuilds its handle on every render and can remount during the diff's first
      // load. A viewer for another scope, or without the item, drops the pending reveal.
      const previous = viewer?.getInstance() ?? detachedInstance;
      if (next === null) {
        detachedInstance = previous;
        viewerScopeKey = undefined;
      } else {
        const instance = next.getInstance();
        viewerScopeKey = scopeKey;
        if (pending !== null && pending.scopeKey !== viewerScopeKey) {
          pending = null;
        } else if (pending !== null && previous !== undefined && instance !== previous) {
          if (instance === undefined || next.getItem(pending.id) === undefined) pending = null;
          else {
            // A new instance starts at the top and from the patch, so it must position and expand again.
            pending.positionedFile = false;
            pending.loadingFile = false;
            delete pending.scrolledFrom;
          }
        }
        detachedInstance = undefined;
      }
      viewer = next;
    },
    request(fileKey: string, range?: SelectedLineRange, onPositioned?: () => void) {
      pending = {
        id: fileKey,
        scopeKey,
        ...(range ? { range } : {}),
        ...(onPositioned ? { onPositioned } : {}),
      };
      // The viewer commits pending React state while it draws a scroll, then restores the position
      // from before it, so nothing scrolls until the selection that comes with a range commits.
      if (range && commit) {
        commitsAsked += 1;
        commit();
      } else flush();
    },
    /** The user scrolled; a reveal still being positioned must not pull them back. */
    cancel() {
      pending = null;
    },
    flush,
    committed(count: number) {
      commitsDone = count;
      flush();
    },
  };
}

export function useCodeViewFileReveal(scopeKey?: string | null) {
  const [commits, commit] = useReducer((count: number) => count + 1, 0);
  // The viewer calls `flush` halfway through a draw, and the rest of that draw loses a scroll
  // started there. A frame asked for after a scroll also runs after the draw of that scroll.
  const [reveal] = useState(() => createCodeViewFileReveal(commit, requestAnimationFrame));
  reveal.setScope(scopeKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer calls `flush` only after drawing a file on screen, so a requested range, or a file that loads off screen, is positioned here
  useEffect(() => reveal.committed(commits));
  return reveal;
}
