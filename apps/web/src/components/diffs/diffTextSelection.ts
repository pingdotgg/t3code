import type { FileDiff, FileDiffMetadata, PostRenderPhase } from "@pierre/diffs";

import { isElementOfAnyWindow, isShadowRootOfAnyWindow } from "~/lib/ownerWindow";

import {
  isEditableOrSearchTarget,
  readRange,
  SourceSelection,
  type SourceRows,
} from "../files/sourceSelection";

type DiffInstance<LAnnotation> = FileDiff<LAnnotation, undefined>;

/** An offset is `line * LINE + column`: more columns than a string can hold characters. */
const LINE = 2 ** 30;
/** A split diff lists its old column before its new one, which is the order of its elements. */
const NEW_COLUMN = 2 ** 22;

/** The lines a diff shows from `first` to `last`, in the order of its elements. */
function shownLines<LAnnotation>(
  instance: DiffInstance<LAnnotation>,
  diff: FileDiffMetadata,
  unified: boolean,
  first: number,
  last: number,
) {
  const expanded = instance["hunksRenderer"].getExpandedHunksMap();
  const { expandUnchanged = false, collapsedContextThreshold = 1 } = instance.options;
  const lines: { readonly line: number; readonly text: string }[] = [];
  const add = (side: "old" | "new", lineIndex: number, rowIndex: number, count: number) => {
    const source = side === "old" ? diff.deletionLines : diff.additionLines;
    const line = rowIndex + (side === "new" && !unified ? NEW_COLUMN : 0);
    const end = Math.min(count, last - line + 1);
    for (let index = Math.max(0, first - line); index < end; index++) {
      lines.push({ line: line + index, text: source[lineIndex + index] ?? "" });
    }
  };
  const addColumn = (side: "old" | "new") => {
    // Unchanged lines before a hunk can be expanded from both ends, and after the last from its start.
    const addGap = (hunkIndex: number, lineIndex: number, rowIndex: number, count: number) => {
      const region = expanded.get(hunkIndex);
      const top = region?.fromStart ?? 0;
      const bottom = hunkIndex < diff.hunks.length ? (region?.fromEnd ?? 0) : 0;
      if (expandUnchanged || count <= collapsedContextThreshold || top + bottom >= count) {
        return add(side, lineIndex, rowIndex, count);
      }
      add(side, lineIndex, rowIndex, top);
      add(side, lineIndex + count - bottom, rowIndex + count - bottom, bottom);
    };
    const source = side === "old" ? diff.deletionLines : diff.additionLines;
    let nextLine = 0;
    let nextRow = 0;
    for (const [hunkIndex, hunk] of diff.hunks.entries()) {
      const start = side === "old" ? hunk.deletionStart : hunk.additionStart;
      const count = side === "old" ? hunk.deletionCount : hunk.additionCount;
      const firstLine = count === 0 ? start : start - 1;
      let row = unified ? hunk.unifiedLineStart : hunk.splitLineStart;
      if (!diff.isPartial) {
        const gap = hunk.collapsedBefore;
        addGap(hunkIndex, firstLine - gap, row - gap, gap);
      }
      for (const content of hunk.hunkContent) {
        const lineIndex = side === "old" ? content.deletionLineIndex : content.additionLineIndex;
        if (content.type === "context") {
          add(side, lineIndex, row, content.lines);
          row += content.lines;
        } else if (unified) {
          add("old", content.deletionLineIndex, row, content.deletions);
          add("new", content.additionLineIndex, row + content.deletions, content.additions);
          row += content.deletions + content.additions;
        } else {
          add(side, lineIndex, row, side === "old" ? content.deletions : content.additions);
          row += Math.max(content.deletions, content.additions);
        }
      }
      nextLine = firstLine + count;
      nextRow = row;
    }
    if (!diff.isPartial && diff.hunks.length > 0 && diff.additionLines.length > 0) {
      addGap(diff.hunks.length, nextLine, nextRow, Math.max(0, source.length - nextLine));
    }
  };
  if (!unified) addColumn("old");
  addColumn("new");

  return lines;
}

interface DiffRows extends SourceRows {
  readonly diff: FileDiffMetadata;
  readonly unified: boolean;
}

/** A diff's rows carry an index that also counts hidden unchanged lines, so that is their line. */
function diffRows<LAnnotation>(instance: DiffInstance<LAnnotation>): DiffRows | undefined {
  // Not `fileDiff`: a refreshed diff stays off screen until it is highlighted.
  const diff = instance["getRenderedDiff"]();
  if (!diff) return undefined;
  const unified = instance.options.diffStyle === "unified";
  const lineOf = (row: HTMLElement) => {
    const [unifiedIndex = 0, splitIndex = 0] = (row.dataset.lineIndex ?? "").split(",").map(Number);
    if (unified) return unifiedIndex;
    return row.closest("[data-deletions]") ? splitIndex : NEW_COLUMN + splitIndex;
  };
  return {
    diff,
    unified,
    lineOf,
    lineAt: (offset) => Math.floor(offset / LINE),
    startOf: (line) => line * LINE,
    endOf: (row) => {
      const text = row.textContent;
      // An empty line is drawn as a line break.
      return lineOf(row) * LINE + (text.endsWith("\n") ? text.length - 1 : text.length);
    },
    end: Infinity,
    // Each column of a split diff has its own run of mounted rows.
    sameRun: (first, last) => first < NEW_COLUMN === last < NEW_COLUMN,
    slice: (start, end) => {
      const first = Math.floor(start / LINE);
      const last = Math.floor(end / LINE);
      return shownLines(instance, diff, unified, first, last)
        .map(({ line, text }, index, all) => {
          // The last line of a file without a final line break can be followed by other rows.
          const whole = index < all.length - 1 && !text.endsWith("\n") ? text + "\n" : text;
          return whole.slice(
            line === first ? start - first * LINE : 0,
            line === last ? end - last * LINE : undefined,
          );
        })
        .join("");
    },
    isSame: (other) => {
      if (!("diff" in other)) return false;
      const previous = other as DiffRows;
      if (previous.unified !== unified) return false;
      return (
        previous.diff === diff ||
        (diff.cacheKey !== undefined && previous.diff.cacheKey === diff.cacheKey)
      );
    },
  };
}

/** The node itself, or the element whose shadow tree it is in. */
function lightNode(node: Node): Node {
  const root = node.getRootNode();
  return isShadowRootOfAnyWindow(root) ? lightNode(root.host) : node;
}

/**
 * Keeps the text selected in a viewer that holds many files, in the file last pressed. A selection
 * that spans files stays the browser's. A caret is not kept, and the document is only listened to
 * from a press in the viewer until the selection is elsewhere.
 */
export class DiffTextSelection<LAnnotation> {
  #selection = new SourceSelection();
  #files = new WeakMap<HTMLElement, DiffInstance<LAnnotation>>();
  #file: DiffInstance<LAnnotation> | undefined;
  /** The element that shows `#file`, unless it is scrolled away. */
  #host: HTMLElement | undefined;
  #unlisten: (() => void) | undefined;

  #listen(viewer: HTMLElement) {
    if (this.#unlisten) return;
    // The viewer's own document: a popped-out panel is in another one.
    const doc = viewer.ownerDocument;
    const view = doc.defaultView ?? window;
    const sync = () => this.#sync(viewer);
    const press = (event: PointerEvent) => {
      // With its file scrolled away the browser holds no selection for this press to clear.
      const elsewhere = event.button === 0 && !viewer.contains(event.target as Node);
      if (elsewhere && !this.#root()) this.stop();
    };
    // A drag that autoscrolls is usually released outside the viewer.
    const release = (event: PointerEvent) => this.#release(viewer, event);
    const allowCopy = (event: Event) => {
      if (this.#answers(viewer, event)) this.#selection.allowCopy(event);
    };
    const copy = (event: ClipboardEvent) => this.#copy(viewer, event);
    doc.addEventListener("selectionchange", sync);
    doc.addEventListener("beforecopy", allowCopy);
    doc.addEventListener("copy", copy);
    view.addEventListener("pointerdown", press, true);
    view.addEventListener("pointerup", release, true);
    view.addEventListener("pointercancel", release, true);
    this.#unlisten = () => {
      doc.removeEventListener("selectionchange", sync);
      doc.removeEventListener("beforecopy", allowCopy);
      doc.removeEventListener("copy", copy);
      view.removeEventListener("pointerdown", press, true);
      view.removeEventListener("pointerup", release, true);
      view.removeEventListener("pointercancel", release, true);
    };
  }

  stop() {
    this.#unlisten?.();
    this.#unlisten = undefined;
    this.#selection.clear();
  }

  #root() {
    return this.#host?.shadowRoot ?? undefined;
  }

  /** Reads the browser's selection. */
  #sync(viewer: HTMLElement) {
    const anchor = viewer.ownerDocument.getSelection()?.anchorNode;
    // Rows that unmounted can leave the anchor in a removed file.
    const light = anchor?.isConnected ? lightNode(anchor) : undefined;
    if (light && !viewer.contains(light)) return this.stop();
    const root = this.#root();
    if (!root) {
      // The caret the browser leaves between files is not the user's, but one in a comment is.
      if (light === anchor && light?.parentElement?.closest("diffs-container")) {
        this.#selection.forget();
      }
      return;
    }
    const range = readRange(root);
    if (range === null && !this.#selection.held) return;
    if (range) {
      const { startContainer, startOffset, endContainer, endOffset } = range;
      const caret = startContainer === endContainer && startOffset === endOffset;
      if (caret && !this.#selection.held) return;
      if (!caret && root.contains(startContainer) && root.contains(endContainer)) {
        const code = root.querySelector("pre");
        const selected = viewer.ownerDocument.createRange();
        selected.setStart(startContainer, startOffset);
        selected.setEnd(endContainer, endOffset);
        // The file's header is in the same tree, and its text is not a row.
        if (!code || !selected.intersectsNode(code)) return this.#selection.forget();
      }
    }
    const rows = this.#file && diffRows(this.#file);
    if (rows) this.#selection.sync(root, rows);
    if (!this.#selection.held) this.#selection.forget();
  }

  onPostRender(host: HTMLElement, instance: DiffInstance<LAnnotation>, phase: PostRenderPhase) {
    if (phase === "unmount") {
      this.#files.delete(host);
      if (instance !== this.#file) return;
      this.#host = undefined;
      this.#selection.park();
      return;
    }
    this.#files.set(host, instance);
    if (instance !== this.#file) return;
    this.#host = host;
    if (!this.#selection.held || !host.shadowRoot) return;
    const rows = diffRows(instance);
    if (rows) this.#selection.render(host.shadowRoot, rows);
  }

  press(viewer: HTMLElement, event: PointerEvent) {
    const { target } = event;
    if (!isElementOfAnyWindow(target)) return;
    // Dragging the scrollbar keeps the selection.
    if (target.matches(".diff-render-surface, [data-search-panel]")) return;
    if ((event.button === 0 && !event.shiftKey) || !this.#selection.held) {
      const host = target.closest<HTMLElement>("diffs-container") ?? undefined;
      const file = host && this.#files.get(host);
      if (file !== this.#file || !this.#host) this.#selection.forget();
      this.#file = file;
      this.#host = file && host;
    }
    const rows = this.#file && diffRows(this.#file);
    if (rows) this.#selection.press(event, this.#root(), rows);
    this.#listen(viewer);
  }

  /**
   * Selects the file last pressed. The browser does so only from a caret in its rows, which a press
   * on a line number or on selected text does not leave, and selects the whole page instead.
   */
  selectAll(viewer: HTMLElement) {
    const root = this.#root();
    const code = root?.querySelector("pre");
    const rows = this.#file && diffRows(this.#file);
    if (!root || !rows || !code?.querySelector("[data-line]")) return false;
    this.#selection.selectAll(root, code, rows);
    this.#listen(viewer);
    return true;
  }

  #release(viewer: HTMLElement, event: PointerEvent) {
    this.#sync(viewer);
    const root = this.#root();
    const rows = this.#file && diffRows(this.#file);
    if (root && rows) this.#selection.follow(event, root, rows);
    if (root && rows && this.#selection.held) this.#selection.release(event, root, rows);
    else this.#selection.endPress();
  }

  /** Whether a copy event is for this viewer. */
  #answers(viewer: HTMLElement, event: Event) {
    if (viewer.contains(event.target as Node)) return true;
    // Removing the selected rows leaves the document without a selection, and then `body` is asked.
    const { activeElement, body } = viewer.ownerDocument;
    if (this.#root() || viewer.ownerDocument.getSelection()?.anchorNode?.isConnected) return false;
    return activeElement === body || viewer.contains(activeElement);
  }

  #copy(viewer: HTMLElement, event: ClipboardEvent) {
    if (event.defaultPrevented || isEditableOrSearchTarget(event)) return;
    this.#sync(viewer);
    if (!this.#file || !this.#selection.held) return;
    if (!this.#answers(viewer, event)) return;
    const rows = diffRows(this.#file);
    const copied = rows && this.#selection.copy(this.#root(), rows);
    if (copied === undefined) return;
    event.clipboardData?.setData("text/plain", copied);
    event.preventDefault();
  }
}
