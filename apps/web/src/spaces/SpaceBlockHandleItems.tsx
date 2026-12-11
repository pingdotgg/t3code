import { useMessages, T, useGT } from "gt-react";
import type { Editor } from "@tiptap/core";
import type { Command } from "@tiptap/pm/state";
import {
  ClipboardCopyIcon,
  CopyIcon,
  MessageSquarePlusIcon,
  BotIcon,
  Trash2Icon,
} from "lucide-react";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import {
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "~/components/ui/menu";
import { MoveBlockItems } from "./databases/blocks/MoveBlockItems";
import type { SpaceEditorAdapter } from "./adapter";
import { copyBlocksAsMarkdown } from "./spaceMarkdownLoader";
import { askAgentAboutBlock, useCanAskAgent } from "./SpaceEditorAskAgent";
import { TURN_INTO, canTurnInto, runTurnInto } from "./spaceEditorSupport";
import { SyncedHandleItems } from "./synced/SyncedHandleItems";
import { TableHandleItems } from "./tables/TableHandleItems";
import { BookmarkHandleItems } from "./bookmarks/BookmarkHandleItems";
import { ColumnsHandleItems } from "./columns/ColumnsHandleItems";

const NOT_CONVERTIBLE = ["table", "table_of_contents", "bookmark", "column_list"];

/** The block handle menu for every block that is not a database. New block items go here. */
export function SpaceBlockHandleItems({
  editor,
  adapter,
  editable,
  blockId,
  can,
  run,
  media,
  blockType,
  convertible,
  mediaEditable,
  canMove,
  onMoveTo,
  onComment,
  caretInBlock,
  onMoveSelected,
  onReplaceMedia,
}: {
  readonly editor: Editor;
  readonly adapter: SpaceEditorAdapter;
  readonly editable: boolean;
  readonly blockId: SpaceBlockId;
  readonly can: (command: Command) => boolean;
  readonly run: (command: Command) => void;
  readonly media: boolean;
  readonly blockType: string | null;
  readonly convertible: boolean;
  readonly mediaEditable: boolean;
  readonly canMove: boolean;
  readonly onMoveTo: () => void;
  readonly onComment: (() => void) | null;
  /** Split and join act on the caret, so they are offered on the block that holds it. */
  readonly caretInBlock: boolean;
  /** Set while several blocks are selected. */
  readonly onMoveSelected: (() => void) | null;
  /** Set on a media block the viewer may swap the file of. */
  readonly onReplaceMedia: (() => void) | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canAsk = useCanAskAgent(adapter.target.environmentId);
  const copyMarkdown = () => {
    const blocks = adapter.blockSubtrees(
      editor.state,
      onMoveSelected ? adapter.selectedBlockIds(editor.state) : [blockId],
    );
    copyBlocksAsMarkdown(blocks);
  };

  return (
    <>
      {onComment || canAsk ? (
        <>
          {onComment ? (
            <MenuItem onClick={onComment}>
              <MessageSquarePlusIcon />
              <T>Comment</T>
            </MenuItem>
          ) : null}
          {canAsk ? (
            <MenuItem onClick={() => askAgentAboutBlock(adapter, blockId)}>
              <BotIcon />
              <T>Ask agent…</T>
            </MenuItem>
          ) : null}
          <MenuSeparator />
        </>
      ) : null}
      {blockType === "table" ? (
        <TableHandleItems editor={editor} adapter={adapter} blockId={blockId} can={can} run={run} />
      ) : null}
      {blockType === "bookmark" ? (
        <BookmarkHandleItems
          editor={editor}
          adapter={adapter}
          blockId={blockId}
          editable={editable}
        />
      ) : null}
      {blockType === "column_list" ? (
        <ColumnsHandleItems
          editor={editor}
          adapter={adapter}
          blockId={blockId}
          can={can}
          run={run}
        />
      ) : null}
      {convertible && !NOT_CONVERTIBLE.includes(blockType ?? "") ? (
        <MenuSub>
          <MenuSubTrigger>
            <T>Turn into</T>
          </MenuSubTrigger>
          <MenuSubPopup>
            {TURN_INTO.map((entry) => (
              <MenuItem
                key={entry.key}
                disabled={!can((state) => canTurnInto(adapter, state, blockId, entry))}
                onClick={() => runTurnInto(editor, editable, adapter, blockId, entry)}
              >
                <entry.icon />
                {resolve(entry.label)}
              </MenuItem>
            ))}
          </MenuSubPopup>
        </MenuSub>
      ) : null}
      <SyncedHandleItems
        editor={editor}
        adapter={adapter}
        blockId={blockId}
        blockType={blockType}
        can={can}
        run={run}
      />
      {blockType === "synced_block" ? null : (
        <MenuItem
          disabled={!can(adapter.duplicate(blockId))}
          onClick={() => run(adapter.duplicate(blockId))}
        >
          <CopyIcon />
          <T>Duplicate</T>
        </MenuItem>
      )}
      <MenuItem onClick={copyMarkdown}>
        <ClipboardCopyIcon />
        <T>Copy as Markdown</T>
      </MenuItem>
      <MoveBlockItems adapter={adapter} blockId={blockId} can={can} run={run} />
      {canMove ? (
        <MenuItem onClick={onMoveTo}>
          <T>Move to…</T>
        </MenuItem>
      ) : null}
      {onMoveSelected ? (
        <MenuItem onClick={onMoveSelected}>
          <T>Move selected blocks…</T>
        </MenuItem>
      ) : null}
      {onReplaceMedia ? (
        <MenuItem onClick={onReplaceMedia}>
          <T>Replace media…</T>
        </MenuItem>
      ) : null}
      {caretInBlock ? (
        <>
          <MenuItem disabled={!can(adapter.split())} onClick={() => run(adapter.split())}>
            <T>Split block</T>
          </MenuItem>
          <MenuItem
            disabled={!can(adapter.joinBackward())}
            onClick={() => run(adapter.joinBackward())}
          >
            <T>Join with previous</T>
          </MenuItem>
        </>
      ) : null}
      <MenuSeparator />
      <MenuItem
        variant="destructive"
        disabled={
          !(media
            ? mediaEditable && can(adapter.removeMedia(blockId))
            : can(adapter.remove(blockId)))
        }
        onClick={() => run(media ? adapter.removeMedia(blockId) : adapter.remove(blockId))}
      >
        <Trash2Icon />
        {media ? gt`Remove media block` : gt`Delete block`}
      </MenuItem>
    </>
  );
}
