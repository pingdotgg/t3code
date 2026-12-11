import { Extension } from "@tiptap/core";
import { NodeSelection, Plugin, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { msg } from "gt-react";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { clipboardType } from "./adapterModel";
import type { SpaceEditorAdapter } from "./adapter";
import { loadSpaceMarkdown, loadedSpaceMarkdown } from "./spaceMarkdownLoader";
import { rootBlockIdAt } from "./spaceMediaDrop";

const MAX_MARKDOWN_CHARS = 200_000;

/** The root block the pasted blocks follow: the selected block, or the one holding the caret. */
function pasteAnchor(state: EditorState): SpaceBlockId | null {
  const { selection } = state;
  const selected =
    selection instanceof NodeSelection && selection.$from.depth === 0
      ? (selection.node.attrs.block?.id as SpaceBlockId | undefined)
      : undefined;
  return selected ?? rootBlockIdAt(state.doc, selection.to);
}

/**
 * Plain text that reads as Markdown becomes blocks after the caret's root block. Anything else,
 * including a refused placement or a converter still loading, falls through to the adapter's own
 * paste handling as text.
 */
function pasteMarkdown(
  adapter: SpaceEditorAdapter,
  view: EditorView,
  event: ClipboardEvent,
  tables: boolean,
) {
  const markdown = loadedSpaceMarkdown();
  const data = event.clipboardData;
  if (!markdown || !data || data.getData(clipboardType) || data.files.length > 0) return false;
  const text = data.getData("text/plain");
  const { state } = view;
  const { selection } = state;
  if (
    text.length === 0 ||
    text.length > MAX_MARKDOWN_CHARS ||
    !markdown.looksLikeMarkdown(text) ||
    !(selection.empty || selection instanceof NodeSelection) ||
    ["code", "spaceTableCell"].includes(selection.$from.parent.type.name)
  )
    return false;
  const capacity = adapter.blockCapacity(state);
  if (capacity < 1) return false;
  const { blocks, truncated } = markdown.spaceBlocksFromMarkdown(text, {
    mintId: () => adapter.newBlockId(),
    maxBlocks: capacity,
    tables,
  });
  if (!adapter.insertBlocksAfter(blocks, pasteAnchor(state))(state, view.dispatch)) return false;
  if (truncated)
    toastManager.add({
      type: "info",
      title: m(msg`Only the first ${{ count: blocks.length }} blocks were pasted.`),
    });
  return true;
}

/** Registered ahead of the adapter's own paste handling, like the media and synced paste. */
export function spaceMarkdownPasteExtension(
  adapter: SpaceEditorAdapter,
  { tables }: { readonly tables: boolean },
) {
  return Extension.create({
    name: "spaceMarkdownPaste",
    priority: 1000,
    addProseMirrorPlugins: () => [
      new Plugin({
        view: (view) => {
          if (view.editable) void loadSpaceMarkdown();
          return {};
        },
        props: {
          handlePaste: (view, event) => pasteMarkdown(adapter, view, event, tables),
          handleDOMEvents: {
            focus: (view) => {
              if (view.editable) void loadSpaceMarkdown();
              return false;
            },
          },
        },
      }),
    ],
  });
}
