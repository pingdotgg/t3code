import type { FileDiff, PostRenderPhase } from "@pierre/diffs";

import { isElementOfAnyWindow, isShadowRootOfAnyWindow } from "~/lib/ownerWindow";

import {
  isEditableOrSearchTarget,
  SourceSelection,
  type SourceRows,
} from "../files/sourceSelection";

type DiffInstance<LAnnotation> = FileDiff<LAnnotation, undefined>;

/**
 * The rows a diff shows, as text. A split diff lists its old column before its new one, which is
 * the order of its elements. Rows carry an index that also counts hidden unchanged lines.
 */
function diffRows<LAnnotation>(instance: DiffInstance<LAnnotation>): SourceRows | undefined {
  // Not `fileDiff`: a refreshed diff stays off screen until it is highlighted.
  const diff = instance["getRenderedDiff"]();
  if (!diff) return undefined;
  const unified = instance.options.diffStyle === "unified";
  const expanded = instance["hunksRenderer"].getExpandedHunksMap();
  const lines: string[] = [];
  const oldLines: number[] = [];
  const newLines: number[] = [];
  const add = (side: "old" | "new", lineIndex: number, rowIndex: number, count: number) => {
    const source = side === "old" ? diff.deletionLines : diff.additionLines;
    const rows = side === "old" && !unified ? oldLines : newLines;
    for (let index = 0; index < count; index++) {
      rows[rowIndex + index] = lines.length;
      lines.push(source[lineIndex + index] ?? "");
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

  const lineStarts = [0];
  let length = 0;
  for (const [index, line] of lines.entries()) {
    // The last line of a file without a final line break can be followed by other rows.
    if (index < lines.length - 1 && !line.endsWith("\n")) lines[index] = line + "\n";
    length += lines[index]!.length;
    if (lines[index]!.endsWith("\n")) lineStarts.push(length);
  }
  return {
    text: lines.join(""),
    lineStarts: () => lineStarts,
    lineOf: (row) => {
      const [unifiedIndex, splitIndex] = (row.dataset.lineIndex ?? "").split(",").map(Number);
      if (unified) return newLines[unifiedIndex ?? -1];
      return (row.closest("[data-deletions]") ? oldLines : newLines)[splitIndex ?? -1];
    },
    owner: instance,
  };
}

/** What `diffRows` reads that changes in place: loading a file's contents rewrites its diff. */
function rowsKey<LAnnotation>(instance: DiffInstance<LAnnotation>) {
  const diff = instance["getRenderedDiff"]();
  const expanded = instance["hunksRenderer"].getExpandedHunksMap();
  return [diff, diff?.additionLines, instance.options.diffStyle, JSON.stringify([...expanded])];
}

/** The node itself, or the element whose shadow tree it is in. */
function lightNode(node: Node): Node {
  const root = node.getRootNode();
  return isShadowRootOfAnyWindow(root) ? lightNode(root.host) : node;
}

/**
 * Keeps the text selection of a viewer that holds many files, in the one file it is in. A
 * selection that spans files stays the browser's.
 */
export class DiffTextSelection<LAnnotation> {
  #selection = new SourceSelection();
  #hosts = new Map<HTMLElement, DiffInstance<LAnnotation>>();
  #file: DiffInstance<LAnnotation> | undefined;
  #pressed: DiffInstance<LAnnotation> | undefined;
  #cache: { readonly key: readonly unknown[]; readonly rows: SourceRows | undefined } | undefined;

  #forget() {
    if (!this.#file) return;
    this.#file = undefined;
    this.#cache = undefined;
    this.#selection.forget();
  }

  /** Built only for the file that holds the selection, and again only when its rows change. */
  #rows(file: DiffInstance<LAnnotation>) {
    const key = [file, ...rowsKey(file)];
    if (!this.#cache || key.some((part, index) => part !== this.#cache!.key[index])) {
      this.#cache = { key, rows: diffRows(file) };
    }
    return this.#cache.rows;
  }

  #rootOf(file: DiffInstance<LAnnotation>) {
    for (const [host, instance] of this.#hosts) {
      if (instance === file) return host.shadowRoot ?? undefined;
    }
    return undefined;
  }

  /** Finds the file the browser's selection is in, and reads the selection. */
  sync(viewer: HTMLElement) {
    const selection = viewer.ownerDocument.getSelection();
    const anchor = selection?.anchorNode;
    // Runs for every caret move in the app, most of them in the composer. Rows that unmounted can
    // leave the anchor in a removed file.
    if (anchor?.isConnected && !viewer.contains(lightNode(anchor))) return this.#forget();
    if (this.#hosts.size === 0) return;
    const shadowRoots = [...this.#hosts.keys()].flatMap((host) => host.shadowRoot ?? []);
    let range: StaticRange | undefined;
    try {
      range = selection?.getComposedRanges({ shadowRoots })[0];
    } catch {
      // Engines without composed ranges keep their own selection and copy.
      return this.#forget();
    }
    if (range) {
      const host = this.#hostOfRows(range);
      if (host) this.#file = this.#hosts.get(host);
      else if (!this.#leftBehind(range)) this.#forget();
    }
    const file = this.#file;
    const root = file && this.#rootOf(file);
    const rows = root && this.#rows(file);
    if (root && rows) this.#selection.sync(root, rows);
  }

  #hostOfRows({ startContainer, startOffset, endContainer, endOffset }: StaticRange) {
    for (const host of this.#hosts.keys()) {
      const root = host.shadowRoot;
      if (!root?.contains(startContainer)) continue;
      const code = root.querySelector("pre");
      if (!code || !root.contains(endContainer)) return undefined;
      const range = host.ownerDocument.createRange();
      range.setStart(startContainer, startOffset);
      range.setEnd(endContainer, endOffset);
      // The file's header is in the same tree, and its text is not a row.
      return range.intersectsNode(code) ? host : undefined;
    }
    return undefined;
  }

  /** Whether this is the caret the browser keeps where the selected file was before it unmounted. */
  #leftBehind({ startContainer, startOffset, endContainer, endOffset }: StaticRange) {
    if (!this.#file || this.#rootOf(this.#file)) return false;
    if (startContainer !== endContainer || startOffset !== endOffset) return false;
    const element = isElementOfAnyWindow(startContainer)
      ? startContainer
      : startContainer.parentElement;
    // A caret in a comment is the user's.
    return !element?.closest("diffs-container");
  }

  onPostRender(host: HTMLElement, instance: DiffInstance<LAnnotation>, phase: PostRenderPhase) {
    if (phase === "unmount") {
      if (this.#hosts.get(host) === instance) this.#hosts.delete(host);
      if (instance === this.#file) this.#selection.park();
      return;
    }
    this.#hosts.set(host, instance);
    if (instance !== this.#file || !host.shadowRoot) return;
    const rows = this.#rows(instance);
    if (rows) this.#selection.render(host.shadowRoot, rows);
  }

  press(viewer: HTMLElement, event: PointerEvent) {
    const target = event.target as Node;
    const extending = event.button !== 0 || event.shiftKey;
    // Dragging the scrollbar keeps the selection.
    if (
      isElementOfAnyWindow(target) &&
      viewer.contains(target) &&
      target.matches(".diff-render-surface, [data-search-panel]")
    ) {
      return;
    }
    if (this.#file && !this.#rootOf(this.#file)) {
      // With its file scrolled away the browser holds no selection for this press to clear.
      if (extending) return;
      this.#forget();
    }
    if (!viewer.contains(target)) return;
    const host = isElementOfAnyWindow(target) ? target.closest("diffs-container") : null;
    this.#pressed = host ? this.#hosts.get(host as HTMLElement) : undefined;
    this.#selection.press(extending);
  }

  /**
   * Selects the file last pressed. The browser does so only from a caret in its rows, which a press
   * on a line number or on selected text does not leave, and selects the whole page instead.
   */
  selectAll(viewer: HTMLElement) {
    const code = this.#pressed && this.#rootOf(this.#pressed)?.querySelector("pre");
    if (!code?.querySelector("[data-line]")) return false;
    viewer.ownerDocument.getSelection()?.selectAllChildren(code);
    this.sync(viewer);
    return true;
  }

  release(viewer: HTMLElement) {
    this.sync(viewer);
    const root = this.#file && this.#rootOf(this.#file);
    const rows = this.#file && this.#rows(this.#file);
    if (root && rows) this.#selection.release(root, rows);
    else if (!this.#file) this.#selection.clear();
  }

  copy(viewer: HTMLElement, event: ClipboardEvent) {
    if (event.defaultPrevented || isEditableOrSearchTarget(event)) return;
    this.sync(viewer);
    const file = this.#file;
    if (!file) return;
    const root = this.#rootOf(file);
    if (!viewer.contains(event.target as Node)) {
      // Removing the selected rows leaves the document without a selection, and then `body` is asked.
      const { activeElement, body } = viewer.ownerDocument;
      const unselected = !viewer.ownerDocument.getSelection()?.anchorNode?.isConnected;
      if (root || !unselected) return;
      if (activeElement !== body && !viewer.contains(activeElement)) return;
    }
    const rows = this.#rows(file);
    const copied = rows && this.#selection.copy(root, rows);
    if (copied === undefined) return;
    event.clipboardData?.setData("text/plain", copied);
    event.preventDefault();
  }
}
