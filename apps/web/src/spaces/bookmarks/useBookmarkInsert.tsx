import type { Editor } from "@tiptap/core";
import { useContext, useState } from "react";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import type { SpaceEditorAdapter } from "../adapter";
import { SpaceEditorWrapperContext, placeAt, runCommand } from "../spaceEditorSupport";
import { SpaceBookmarkPreviewContext } from "./bookmarkPreview";
import { insertBookmark } from "./bookmarkInsert";
import { fillBookmarkPreview } from "./bookmarkRefresh";
import { SpaceBookmarkUrlPopover } from "./SpaceBookmarkUrlPopover";

const POPOVER_WIDTH = 320;

/** The slash menu's Bookmark entry: `open` asks for an address at the caret, `popover` renders the field. */
export function useBookmarkInsert({
  editor,
  adapter,
  editable,
}: {
  readonly editor: Editor;
  readonly adapter: SpaceEditorAdapter;
  readonly editable: boolean;
}) {
  const wrapper = useContext(SpaceEditorWrapperContext);
  const preview = useContext(SpaceBookmarkPreviewContext);
  const [request, setRequest] = useState<{
    readonly afterId: SpaceBlockId | null;
    readonly left: number;
    readonly top: number;
  } | null>(null);
  const open = (afterId: SpaceBlockId | null) => {
    const at = placeAt(editor, wrapper, editor.state.selection.from, POPOVER_WIDTH);
    setRequest({ afterId, left: at?.left ?? 0, top: (at?.bottom ?? 0) + 4 });
  };
  const close = () => {
    setRequest(null);
    if (!editor.isDestroyed) editor.view.focus();
  };
  const popover = request ? (
    <SpaceBookmarkUrlPopover
      at={request}
      onCancel={close}
      onSubmit={(url) => {
        const made: { id: SpaceBlockId | null } = { id: null };
        runCommand(
          editor,
          editable,
          insertBookmark(adapter, request.afterId, url, (id) => {
            made.id = id;
          }),
        );
        setRequest(null);
        if (made.id !== null && preview)
          void fillBookmarkPreview(editor, adapter, made.id, preview);
      }}
    />
  ) : null;
  return { open, popover };
}
