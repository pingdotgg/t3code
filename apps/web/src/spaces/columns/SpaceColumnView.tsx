import { T } from "gt-react";
import {
  NodeViewContent,
  NodeViewWrapper,
  useEditorState,
  type NodeViewProps,
} from "@tiptap/react";
import { useContext } from "react";
import type { SpaceBlock } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { runCommand } from "../spaceEditorSupport";
import { SpaceEditorAdapterContext } from "../spaceNodeViews";
import { fillColumn } from "./columnsCommands";

/** One column of a column list; an empty one offers a place to start writing. */
export function SpaceColumnView({ node, editor }: NodeViewProps) {
  const adapter = useContext(SpaceEditorAdapterContext);
  const block = node.attrs.block as SpaceBlock;
  const editable = useEditorState({ editor, selector: ({ editor }) => editor.isEditable });
  return (
    <NodeViewWrapper data-space-column={block.id}>
      <NodeViewContent />
      {editable && adapter && node.childCount === 0 ? (
        <div contentEditable={false}>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => runCommand(editor, true, fillColumn(adapter, block.id))}
          >
            <T>Empty column</T>
          </Button>
        </div>
      ) : null}
    </NodeViewWrapper>
  );
}
