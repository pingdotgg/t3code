import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection, type Command, type EditorState, type Selection } from "@tiptap/pm/state";
import { isSpaceTableBlock } from "@t2code/client-runtime/spaces";
import {
  SPACE_TABLE_MAX_COLUMNS,
  SPACE_TABLE_MAX_ROWS,
  type SpaceBlock,
  type SpaceBlockId,
} from "@t2code/contracts/spaces";

const idOf = (node: ProseMirrorNode) => (node.attrs.block as SpaceBlock).id;

interface TableAt {
  readonly pos: number;
  readonly node: ProseMirrorNode;
  /** The caret's cell, or null when the caret is outside this table. */
  readonly caret: { readonly row: number; readonly column: number } | null;
}

/** The table `id`, or the one holding the caret. */
function locate(
  { doc, selection }: { readonly doc: ProseMirrorNode; readonly selection: Selection },
  id?: SpaceBlockId,
): TableAt | null {
  const { $head } = selection;
  let found: { pos: number; node: ProseMirrorNode } | null = null;
  if (id === undefined) {
    for (let depth = $head.depth; depth > 0 && !found; depth--)
      if ($head.node(depth).type.name === "spaceTable")
        found = { pos: $head.before(depth), node: $head.node(depth) };
  } else {
    doc.descendants((node, pos) => {
      if (found) return false;
      if (node.type.name !== "spaceTable") return true;
      if (idOf(node) === id) found = { pos, node };
      return false;
    });
  }
  if (!found) return null;
  const { pos, node } = found;
  const row = $head.depth - 1;
  const caret =
    $head.parent.type.name === "spaceTableCell" && row > 0 && $head.node(row - 1) === node
      ? { row: $head.index(row - 1), column: $head.index(row) }
      : null;
  return { pos, node, caret };
}

/** The position before a row (or, with `column`, before a cell). */
function offsetOf({ pos, node }: TableAt, row: number, column?: number): number {
  let at = pos + 1;
  for (let i = 0; i < row; i++) at += node.child(i).nodeSize;
  if (column === undefined) return at;
  const cells = node.child(row);
  at += 1;
  for (let i = 0; i < column; i++) at += cells.child(i).nodeSize;
  return at;
}

const caretIn = (doc: ProseMirrorNode, at: TableAt, row: number, column: number) => {
  const start = offsetOf(at, row, column);
  return TextSelection.create(doc, start + 1 + at.node.child(row).child(column).content.size);
};

const emptyRow = (state: EditorState, cells: number) =>
  state.schema.nodes.spaceTableRow!.create(
    null,
    Array.from({ length: cells }, () => state.schema.nodes.spaceTableCell!.create()),
  );

/** Adds a row below the caret's row (or at the end); the caret lands in `column` of the new row. */
export function addTableRow(id?: SpaceBlockId, column?: number): Command {
  return (state, dispatch) => {
    const at = locate(state, id);
    if (!at || at.node.childCount >= SPACE_TABLE_MAX_ROWS) return false;
    if (!dispatch) return true;
    const row = at.caret?.row ?? at.node.childCount - 1;
    const tr = state.tr.insert(
      offsetOf(at, row) + at.node.child(row).nodeSize,
      emptyRow(state, at.node.child(0).childCount),
    );
    const next = locate(tr, idOf(at.node));
    tr.setSelection(caretIn(tr.doc, next ?? at, row + 1, column ?? at.caret?.column ?? 0));
    dispatch(closeHistory(tr).scrollIntoView());
    return true;
  };
}

/** Adds a column right of the caret's column (or at the end). */
export function addTableColumn(id?: SpaceBlockId): Command {
  return (state, dispatch) => {
    const at = locate(state, id);
    if (!at || at.node.child(0).childCount >= SPACE_TABLE_MAX_COLUMNS) return false;
    if (!dispatch) return true;
    const column = at.caret?.column ?? at.node.child(0).childCount - 1;
    const tr = state.tr;
    for (let row = at.node.childCount - 1; row >= 0; row--) {
      const cell = at.node.child(row).child(column);
      tr.insert(
        offsetOf(at, row, column) + cell.nodeSize,
        state.schema.nodes.spaceTableCell!.create(),
      );
    }
    const next = locate(tr, idOf(at.node));
    if (next) tr.setSelection(caretIn(tr.doc, next, at.caret?.row ?? 0, column + 1));
    dispatch(closeHistory(tr).scrollIntoView());
    return true;
  };
}

/** Deletes the caret's row (or the last one); a table keeps at least one. */
export function deleteTableRow(id?: SpaceBlockId): Command {
  return (state, dispatch) => {
    const at = locate(state, id);
    if (!at || at.node.childCount <= 1) return false;
    if (!dispatch) return true;
    const row = at.caret?.row ?? at.node.childCount - 1;
    const from = offsetOf(at, row);
    const tr = state.tr.delete(from, from + at.node.child(row).nodeSize);
    const next = locate(tr, idOf(at.node));
    if (next && at.caret)
      tr.setSelection(
        caretIn(tr.doc, next, Math.min(row, next.node.childCount - 1), at.caret.column),
      );
    dispatch(closeHistory(tr).scrollIntoView());
    return true;
  };
}

/** Deletes the caret's column (or the last one); a table keeps at least one. */
export function deleteTableColumn(id?: SpaceBlockId): Command {
  return (state, dispatch) => {
    const at = locate(state, id);
    if (!at || at.node.child(0).childCount <= 1) return false;
    if (!dispatch) return true;
    const column = at.caret?.column ?? at.node.child(0).childCount - 1;
    const tr = state.tr;
    for (let row = at.node.childCount - 1; row >= 0; row--) {
      const from = offsetOf(at, row, column);
      tr.delete(from, from + at.node.child(row).child(column).nodeSize);
    }
    const next = locate(tr, idOf(at.node));
    if (next && at.caret)
      tr.setSelection(
        caretIn(tr.doc, next, at.caret.row, Math.min(column, next.node.child(0).childCount - 1)),
      );
    dispatch(closeHistory(tr).scrollIntoView());
    return true;
  };
}

/** Moves the caret to the end of another cell, in reading order or one row down; false at the edge. */
export function goToTableCell(move: "next" | "previous" | "below"): Command {
  return (state, dispatch) => {
    const at = locate(state);
    if (!at?.caret) return false;
    const { row, column } = at.caret;
    const width = at.node.child(0).childCount;
    const index = row * width + column + (move === "next" ? 1 : move === "previous" ? -1 : width);
    if (index < 0 || index >= at.node.childCount * width) return false;
    if (dispatch)
      dispatch(
        state.tr
          .setSelection(caretIn(state.doc, at, Math.floor(index / width), index % width))
          .scrollIntoView(),
      );
    return true;
  };
}

/** Whether the caret sits in a table cell. */
export function inTableCell(state: EditorState): boolean {
  return state.selection.$head.parent.type.name === "spaceTableCell";
}

/** Whether the caret is at the very start of its cell. */
export function atTableCellStart(state: EditorState): boolean {
  return state.selection.empty && state.selection.$head.parentOffset === 0;
}

/** Whether table `id` shows its first row as a header. */
export function tableHasHeaderRow(state: EditorState, id: SpaceBlockId): boolean {
  const block: unknown = locate(state, id)?.node.attrs.block;
  return isSpaceTableBlock(block) && block.content.headerRow;
}
