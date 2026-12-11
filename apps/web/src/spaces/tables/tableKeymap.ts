import { Extension, type Editor } from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";

import { addTableRow, atTableCellStart, goToTableCell, inTableCell } from "./tableCommands";

const inCell = (editor: Editor) =>
  editor.isEditable && !editor.view.composing && inTableCell(editor.state);

const act =
  (run: (view: EditorView) => void) =>
  ({ editor }: { readonly editor: Editor }) => {
    if (!inCell(editor)) return false;
    run(editor.view);
    return true;
  };

/**
 * Table keys, ahead of the adapter's block keys. They act only for a caret inside a cell and
 * never while composing, and none of them merges cells or removes the table.
 */
export const spaceTableKeymap = Extension.create({
  name: "spaceTableKeys",
  priority: 1000,
  addKeyboardShortcuts: () => ({
    Tab: act(({ state, dispatch }) => {
      if (!goToTableCell("next")(state, dispatch)) addTableRow(undefined, 0)(state, dispatch);
    }),
    "Shift-Tab": act(({ state, dispatch }) => {
      goToTableCell("previous")(state, dispatch);
    }),
    Enter: act(({ state, dispatch }) => {
      if (!goToTableCell("below")(state, dispatch)) addTableRow()(state, dispatch);
    }),
    "Shift-Enter": act((view) => view.dispatch(view.state.tr.insertText("\n"))),
    Backspace: ({ editor }) => inCell(editor) && atTableCellStart(editor.state),
  }),
});
