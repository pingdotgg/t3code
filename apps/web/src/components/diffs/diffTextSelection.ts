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

/** Every line a diff shows, in the order of its elements. Walks the whole file, so only for a copy. */
function shownLines<LAnnotation>(
  instance: DiffInstance<LAnnotation>,
  diff: FileDiffMetadata,
  unified: boolean,
) {
  const expanded = instance["hunksRenderer"].getExpandedHunksMap();
  const lines: { readonly line: number; readonly text: string }[] = [];
  const add = (side: "old" | "new", lineIndex: number, rowIndex: number, count: number) => {
    const source = side === "old" ? diff.deletionLines : diff.additionLines;
    const column = side === "new" && !unified ? NEW_COLUMN : 0;
    for (let index = 0; index < count; index++) {
      lines.push({ line: column + rowIndex + index, text: source[lineIndex + index] ?? "" });
    }
  };
  const addColumn = (side: "old" | "new") => {
    // Unchanged lines around the hunks: both ends of a gap can be expanded, never its middle.
    const addGap = (lineIndex: number, rowIndex: number, count: number) => {
      const hidden = (index: number) =>
        instance.isLineInCollapsedContext(
          lineIndex + index + 1,
          side === "old" ? "deletions" : "additions",
          expanded,
        );
      let top = 0;
      while (top < count && !hidden(top)) top++;
      let bottom = count;
      while (bottom > top && !hidden(bottom - 1)) bottom--;
      add(side, lineIndex, rowIndex, top);
      add(side, lineIndex + bottom, rowIndex + bottom, count - bottom);
    };
    const source = side === "old" ? diff.deletionLines : diff.additionLines;
    let nextLine = 0;
    let nextRow = 0;
    for (const hunk of diff.hunks) {
      const start = side === "old" ? hunk.deletionStart : hunk.additionStart;
      const count = side === "old" ? hunk.deletionCount : hunk.additionCount;
      const firstLine = count === 0 ? start : start - 1;
      let row = unified ? hunk.unifiedLineStart : hunk.splitLineStart;
      if (!diff.isPartial) {
        addGap(firstLine - hunk.collapsedBefore, row - hunk.collapsedBefore, hunk.collapsedBefore);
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
      addGap(nextLine, nextRow, Math.max(0, source.length - nextLine));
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
  const between = (first: number, last: number) =>
    shownLines(instance, diff, unified).filter(({ line }) => line >= first && line <= last);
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
    distance: (first, last) => between(first, last).length - 1,
    slice: (start, end) => {
      const first = Math.floor(start / LINE);
      const last = Math.floor(end / LINE);
      return between(first, last)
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
  #hosts = new Map<HTMLElement, DiffInstance<LAnnotation>>();
  #file: DiffInstance<LAnnotation> | undefined;
  #unlisten: (() => void) | undefined;

  #listen(viewer: HTMLElement) {
    if (this.#unlisten) return;
    // The viewer's own document: a thread pop-out is another one.
    const doc = viewer.ownerDocument;
    const view = doc.defaultView ?? window;
    const sync = () => this.#sync(viewer);
    const press = (event: PointerEvent) => {
      // With its file scrolled away the browser holds no selection for this press to clear.
      const elsewhere = event.button === 0 && !viewer.contains(event.target as Node);
      if (elsewhere && !this.#root()) this.stop();
    };
    // A drag that autoscrolls is usually released outside the viewer.
    const release = () => this.#release(viewer);
    const copy = (event: ClipboardEvent) => this.#copy(viewer, event);
    doc.addEventListener("selectionchange", sync);
    doc.addEventListener("copy", copy);
    view.addEventListener("pointerdown", press, true);
    view.addEventListener("pointerup", release, true);
    view.addEventListener("pointercancel", release, true);
    this.#unlisten = () => {
      doc.removeEventListener("selectionchange", sync);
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
    for (const [host, instance] of this.#hosts) {
      if (instance === this.#file) return host.shadowRoot ?? undefined;
    }
    return undefined;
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
      if (this.#hosts.get(host) === instance) this.#hosts.delete(host);
      if (instance === this.#file) this.#selection.park();
      return;
    }
    this.#hosts.set(host, instance);
    if (instance !== this.#file || !this.#selection.held || !host.shadowRoot) return;
    const rows = diffRows(instance);
    if (rows) this.#selection.render(host.shadowRoot, rows);
  }

  press(viewer: HTMLElement, event: PointerEvent) {
    const { target } = event;
    if (!isElementOfAnyWindow(target)) return;
    // Dragging the scrollbar keeps the selection.
    if (target.matches(".diff-render-surface, [data-search-panel]")) return;
    const extending = event.button !== 0 || event.shiftKey;
    if (!extending || !this.#selection.held) {
      const host = target.closest<HTMLElement>("diffs-container");
      const file = host ? this.#hosts.get(host) : undefined;
      if (file !== this.#file || !this.#root()) this.#selection.forget();
      this.#file = file;
    }
    this.#selection.press(extending);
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

  #release(viewer: HTMLElement) {
    this.#sync(viewer);
    const root = this.#root();
    const rows = this.#file && diffRows(this.#file);
    if (root && rows && this.#selection.held) this.#selection.release(root, rows);
    else this.#selection.endPress();
  }

  #copy(viewer: HTMLElement, event: ClipboardEvent) {
    if (event.defaultPrevented || isEditableOrSearchTarget(event)) return;
    this.#sync(viewer);
    if (!this.#file || !this.#selection.held) return;
    const root = this.#root();
    if (!viewer.contains(event.target as Node)) {
      // Removing the selected rows leaves the document without a selection, and then `body` is asked.
      const { activeElement, body } = viewer.ownerDocument;
      const unselected = !viewer.ownerDocument.getSelection()?.anchorNode?.isConnected;
      if (root || !unselected) return;
      if (activeElement !== body && !viewer.contains(activeElement)) return;
    }
    const rows = diffRows(this.#file);
    const copied = rows && this.#selection.copy(root, rows);
    if (copied === undefined) return;
    event.clipboardData?.setData("text/plain", copied);
    event.preventDefault();
  }
}
