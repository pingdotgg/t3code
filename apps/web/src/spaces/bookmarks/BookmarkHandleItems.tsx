import { T, msg } from "gt-react";
import type { Editor } from "@tiptap/core";
import { CopyIcon, RefreshCwIcon } from "lucide-react";
import { useContext } from "react";
import { isSpaceBookmarkBlock } from "@t2code/client-runtime/spaces";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import { m } from "~/i18n/messages";
import { MenuItem, MenuSeparator } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import type { SpaceEditorAdapter } from "../adapter";
import { entries } from "../adapterModel";
import { SpaceBookmarkPreviewContext } from "./bookmarkPreview";
import { fillBookmarkPreview } from "./bookmarkRefresh";

/** Handle menu entries of a bookmark: copy its link, and fetch its title and description again. */
export function BookmarkHandleItems({
  editor,
  adapter,
  blockId,
  editable,
}: {
  readonly editor: Editor;
  readonly adapter: SpaceEditorAdapter;
  readonly blockId: SpaceBlockId;
  readonly editable: boolean;
}) {
  const preview = useContext(SpaceBookmarkPreviewContext);
  const url = () => {
    const block = entries(editor.state.doc).find((item) => item.block.id === blockId)?.block;
    return block && isSpaceBookmarkBlock(block) ? block.content.url : null;
  };
  const copy = () => {
    const link = url();
    if (link === null) return;
    void navigator.clipboard.writeText(link).then(
      () => toastManager.add({ type: "success", title: m(msg("Link copied")) }),
      () => toastManager.add({ type: "error", title: m(msg("Couldn't copy the link")) }),
    );
  };
  return (
    <>
      <MenuItem onClick={copy}>
        <CopyIcon />
        <T>Copy link</T>
      </MenuItem>
      {editable && preview ? (
        <MenuItem onClick={() => void fillBookmarkPreview(editor, adapter, blockId, preview, true)}>
          <RefreshCwIcon />
          <T>Refresh preview</T>
        </MenuItem>
      ) : null}
      <MenuSeparator />
    </>
  );
}
