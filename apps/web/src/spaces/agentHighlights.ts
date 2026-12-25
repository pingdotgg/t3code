import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

const AGENT_CHANGED_CLASS = "space-agent-changed";
/** editor.css shows the attribute's value under the block. */
const NOT_SYNCED_ATTRIBUTE = "data-space-not-synced";

interface Highlights {
  ids: ReadonlySet<SpaceBlockId>;
  notSynced: { readonly ids: ReadonlySet<SpaceBlockId>; readonly label: string };
  doc: ProseMirrorNode | null;
  decorations: DecorationSet;
}

declare module "@tiptap/core" {
  interface Storage {
    spaceAgentHighlights: Highlights;
  }
}

function decorate(doc: ProseMirrorNode, { ids, notSynced }: Highlights) {
  const found: Decoration[] = [];
  let left = ids.size + notSynced.ids.size;
  // Blocks inside a marked one are not marked again.
  let marked = 0;
  doc.descendants((node, pos) => {
    if (left <= 0) return false;
    const id = node.attrs.block?.id as SpaceBlockId | undefined;
    if (id === undefined) return true;
    if (ids.has(id)) {
      left -= 1;
      found.push(Decoration.node(pos, pos + node.nodeSize, { class: AGENT_CHANGED_CLASS }));
    }
    if (notSynced.ids.has(id)) {
      left -= 1;
      if (pos >= marked) {
        marked = pos + node.nodeSize;
        found.push(Decoration.node(pos, marked, { [NOT_SYNCED_ATTRIBUTE]: notSynced.label }));
      }
    }
    return true;
  });
  return DecorationSet.create(doc, found);
}

/**
 * The ids live in the editor's storage, not in the ProseMirror state: the bridge rebuilds that
 * state whenever the page window changes, which would drop them. Ids of blocks the editor has
 * not loaded are ignored.
 */
export function spaceAgentHighlightsExtension() {
  return Extension.create<unknown, Highlights>({
    name: "spaceAgentHighlights",
    addStorage: () => ({
      ids: new Set(),
      notSynced: { ids: new Set(), label: "" },
      doc: null,
      decorations: DecorationSet.empty,
    }),
    addProseMirrorPlugins() {
      const storage = this.storage;
      return [
        new Plugin({
          props: {
            decorations: ({ doc }) => {
              if (storage.ids.size === 0 && storage.notSynced.ids.size === 0) return null;
              if (storage.doc !== doc) {
                storage.doc = doc;
                storage.decorations = decorate(doc, storage);
              }
              return storage.decorations;
            },
          },
        }),
      ];
    },
  });
}

/** Repaints only when the set differs from the one shown. */
export function setAgentHighlights(editor: Editor, ids: ReadonlySet<SpaceBlockId>): void {
  if (editor.isDestroyed) return;
  const storage = editor.storage.spaceAgentHighlights;
  if (storage.ids.size === 0 && ids.size === 0) return;
  storage.ids = ids;
  storage.doc = null;
  editor.view.updateState(editor.view.state);
}

/** Marks the blocks a synced page keeps to itself. */
export function setNotSyncedMarks(
  editor: Editor,
  ids: ReadonlySet<SpaceBlockId>,
  label: string,
): void {
  if (editor.isDestroyed) return;
  const storage = editor.storage.spaceAgentHighlights;
  if (storage.notSynced.ids.size === 0 && ids.size === 0) return;
  storage.notSynced = { ids, label };
  storage.doc = null;
  editor.view.updateState(editor.view.state);
}
