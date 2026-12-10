import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { msg } from "gt-react";
import type { SpaceBlockId } from "@t2code/contracts/spaces";
import { m } from "~/i18n/messages";
import { clipboardType } from "./adapterModel";
import { BLOCK_DRAG_TYPE } from "./blockDrag";
import type { SpaceMediaIntake, SpaceMediaPlaceholder } from "./spaceMediaIntake";

const blockIdOf = (node: ProseMirrorNode | null | undefined) =>
  (node?.attrs.block?.id as SpaceBlockId | undefined) ?? null;

/** The root block holding a position; between two root blocks, the one before it. */
export function rootBlockIdAt(doc: ProseMirrorNode, pos: number): SpaceBlockId | null {
  const $pos = doc.resolve(Math.min(Math.max(pos, 0), doc.content.size));
  if ($pos.depth >= 1) return blockIdOf($pos.node(1));
  return blockIdOf($pos.nodeBefore ?? $pos.nodeAfter);
}

/** Where a pasted file goes: after the root block of the caret, or of the selected block. */
export function selectionAnchor(state: EditorState): SpaceBlockId | null {
  const { selection } = state;
  if (selection instanceof NodeSelection && selection.$from.depth === 0)
    return blockIdOf(selection.node);
  return rootBlockIdAt(state.doc, selection.to);
}

function placeholderPosition(doc: ProseMirrorNode, anchorId: SpaceBlockId | null) {
  let at = doc.content.size;
  if (anchorId)
    doc.forEach((node, offset) => {
      if (blockIdOf(node) === anchorId) at = offset + node.nodeSize;
    });
  return at;
}

const STATUS_LABELS = {
  waiting: msg("Waiting…"),
  uploading: msg("Uploading…"),
  placing: msg("Adding to the page…"),
} as const;

function placeholderElement(placeholder: SpaceMediaPlaceholder) {
  const root = document.createElement("div");
  root.setAttribute("data-space-upload-placeholder", "");
  root.contentEditable = "false";
  const label = document.createElement("div");
  const name = document.createElement("span");
  name.textContent = placeholder.name;
  const status = document.createElement("span");
  status.textContent = m(STATUS_LABELS[placeholder.status]);
  label.append(name, status);
  const bar = document.createElement("div");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", placeholder.name);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(placeholder.percent));
  const fill = document.createElement("div");
  fill.style.width = `${placeholder.percent}%`;
  bar.append(fill);
  root.append(label, bar);
  return root;
}

/**
 * Runs ahead of the adapter's own paste and drop handling: files become media blocks after the
 * caret or drop block, and a placeholder shows where each one is going while it uploads.
 */
export function spaceMediaDropExtension(intake: SpaceMediaIntake) {
  const placeholders = new PluginKey("spaceMediaPlaceholders");
  return Extension.create({
    name: "spaceMediaDrop",
    priority: 1000,
    addProseMirrorPlugins: () => [
      new Plugin({
        key: placeholders,
        view: (view) => {
          intake.attach(view);
          const unsubscribe = intake.subscribe(() => {
            if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(placeholders, true));
          });
          return {
            destroy: () => {
              unsubscribe();
              intake.detach(view);
            },
          };
        },
        props: {
          decorations: (state) => {
            const pending = intake.getSnapshot();
            if (pending.length === 0) return null;
            return DecorationSet.create(
              state.doc,
              pending.map((placeholder) =>
                Decoration.widget(
                  placeholderPosition(state.doc, placeholder.anchorId),
                  () => placeholderElement(placeholder),
                  {
                    side: 1,
                    key: `${placeholder.id}:${placeholder.status}:${placeholder.percent}`,
                  },
                ),
              ),
            );
          },
          handlePaste: (view, event) => {
            const data = event.clipboardData;
            // Office apps put a picture of the cells next to their text; the text is what was meant.
            if (
              !data ||
              data.files.length === 0 ||
              data.types.includes(clipboardType) ||
              data.getData("text/plain") !== ""
            )
              return false;
            intake.add(Array.from(data.files), { anchorId: selectionAnchor(view.state) });
            return true;
          },
          handleDOMEvents: {
            drop: (view, event) => {
              const transfer = event.dataTransfer;
              if (
                !view.editable ||
                !transfer ||
                transfer.types.includes(BLOCK_DRAG_TYPE) ||
                !transfer.types.includes("Files")
              )
                return false;
              event.preventDefault();
              const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
              intake.add(Array.from(transfer.files), {
                anchorId: at ? rootBlockIdAt(view.state.doc, at.pos) : null,
              });
              return true;
            },
          },
        },
      }),
    ],
  });
}
