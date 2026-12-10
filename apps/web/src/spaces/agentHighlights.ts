import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

const AGENT_CHANGED_CLASS = "space-agent-changed";

interface Highlights {
  ids: ReadonlySet<SpaceBlockId>;
  doc: ProseMirrorNode | null;
  decorations: DecorationSet;
}

declare module "@tiptap/core" {
  interface Storage {
    spaceAgentHighlights: Highlights;
  }
}

function decorate(doc: ProseMirrorNode, ids: ReadonlySet<SpaceBlockId>) {
  const found: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (found.length >= ids.size) return false;
    const id = node.attrs.block?.id as SpaceBlockId | undefined;
    if (id !== undefined && ids.has(id))
      found.push(Decoration.node(pos, pos + node.nodeSize, { class: AGENT_CHANGED_CLASS }));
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
    addStorage: () => ({ ids: new Set(), doc: null, decorations: DecorationSet.empty }),
    addProseMirrorPlugins() {
      const storage = this.storage;
      return [
        new Plugin({
          props: {
            decorations: ({ doc }) => {
              if (storage.ids.size === 0) return null;
              if (storage.doc !== doc) {
                storage.doc = doc;
                storage.decorations = decorate(doc, storage.ids);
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
