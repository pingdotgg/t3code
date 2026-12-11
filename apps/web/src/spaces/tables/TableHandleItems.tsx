import { T } from "gt-react";
import { useEditorState } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import type { Command } from "@tiptap/pm/state";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import { MenuCheckboxItem, MenuItem, MenuSeparator } from "~/components/ui/menu";
import type { SpaceEditorAdapter } from "../adapter";
import {
  addTableColumn,
  addTableRow,
  deleteTableColumn,
  deleteTableRow,
  tableHasHeaderRow,
} from "./tableCommands";

/** Handle menu entries of a table; rows and columns act on the caret's cell, or the last one. */
export function TableHandleItems({
  editor,
  adapter,
  blockId,
  can,
  run,
}: {
  readonly editor: Editor;
  readonly adapter: SpaceEditorAdapter;
  readonly blockId: SpaceBlockId;
  readonly can: (command: Command) => boolean;
  readonly run: (command: Command) => void;
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      headerRow: tableHasHeaderRow(editor.state, blockId),
      canHeader: can(adapter.setTableHeaderRow(blockId, !tableHasHeaderRow(editor.state, blockId))),
      canAddRow: can(addTableRow(blockId)),
      canAddColumn: can(addTableColumn(blockId)),
      canDeleteRow: can(deleteTableRow(blockId)),
      canDeleteColumn: can(deleteTableColumn(blockId)),
    }),
  });
  return (
    <>
      <MenuCheckboxItem
        checked={state.headerRow}
        disabled={!state.canHeader}
        onCheckedChange={(next) => run(adapter.setTableHeaderRow(blockId, next))}
      >
        <T>Header row</T>
      </MenuCheckboxItem>
      <MenuItem disabled={!state.canAddRow} onClick={() => run(addTableRow(blockId))}>
        <T>Add row</T>
      </MenuItem>
      <MenuItem disabled={!state.canAddColumn} onClick={() => run(addTableColumn(blockId))}>
        <T>Add column</T>
      </MenuItem>
      <MenuItem disabled={!state.canDeleteRow} onClick={() => run(deleteTableRow(blockId))}>
        <T>Delete row</T>
      </MenuItem>
      <MenuItem disabled={!state.canDeleteColumn} onClick={() => run(deleteTableColumn(blockId))}>
        <T>Delete column</T>
      </MenuItem>
      <MenuSeparator />
    </>
  );
}
