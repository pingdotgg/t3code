import { T } from "gt-react";
import { useEditorState } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import type { Command } from "@tiptap/pm/state";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import { MenuItem, MenuSeparator } from "~/components/ui/menu";
import type { SpaceEditorAdapter } from "../adapter";
import { addColumn, removeLastColumn, unwrapColumns } from "./columnsCommands";

/** Handle menu entries of a column list; Unwrap is the way back to plain blocks. */
export function ColumnsHandleItems({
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
  const allowed = useEditorState({
    editor,
    selector: () => ({
      add: can(addColumn(adapter, blockId)),
      remove: can(removeLastColumn(adapter, blockId)),
      unwrap: can(unwrapColumns(adapter, blockId)),
    }),
  });
  return (
    <>
      <MenuItem disabled={!allowed.add} onClick={() => run(addColumn(adapter, blockId))}>
        <T>Add column</T>
      </MenuItem>
      <MenuItem disabled={!allowed.remove} onClick={() => run(removeLastColumn(adapter, blockId))}>
        <T>Remove last column</T>
      </MenuItem>
      <MenuItem disabled={!allowed.unwrap} onClick={() => run(unwrapColumns(adapter, blockId))}>
        <T>Unwrap columns</T>
      </MenuItem>
      <MenuSeparator />
    </>
  );
}
