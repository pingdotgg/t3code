import { type Editor, Extension } from "@tiptap/core";
import type { ComposerContextId, ThreadGroup } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  THREAD_GROUP_CONTEXT_KIND,
  threadGroupReferenceRuns,
} from "@t3tools/shared/composerContextReferences";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Plugin } from "@tiptap/pm/state";

type GroupOf = (contextId: ComposerContextId) => ThreadGroup | null | undefined;

declare module "@tiptap/core" {
  interface Storage {
    "composer-thread-groups": { groupOf: GroupOf };
  }
}

interface ChildSpan {
  readonly pos: number;
  readonly size: number;
  readonly start: number;
  readonly end: number;
}

/**
 * Turns each run of thread chips from one group into a single group chip. Its source keeps every
 * reference, so the sent prompt is unchanged. A merged chip never splits, so it stays as dropped.
 */
export function mergeThreadGroupRuns(state: EditorState, groupOf: GroupOf): Transaction | null {
  const type = state.schema.nodes["composer-context-reference"];
  if (!type) return null;
  const replacements: Array<{ from: number; to: number; source: string; group: ThreadGroup }> = [];
  state.doc.descendants((block, blockPos) => {
    if (!block.isTextblock) return true;
    let threadChips = 0;
    block.forEach((child) => {
      if (child.type === type && String(child.attrs.kind).startsWith("thread")) threadChips += 1;
    });
    if (threadChips < 2) return false;
    let text = "";
    const spans: ChildSpan[] = [];
    block.forEach((child, offset) => {
      // Any other atom or a line break ends a run.
      const piece = child.isText
        ? child.text!
        : child.type === type
          ? String(child.attrs.source)
          : "\n";
      if (child.type === type) {
        spans.push({
          pos: blockPos + 1 + offset,
          size: child.nodeSize,
          start: text.length,
          end: text.length + piece.length,
        });
      }
      text += piece;
    });
    for (const run of threadGroupReferenceRuns(text, groupOf)) {
      const first = spans.find((span) => span.start === run.start);
      const last = spans.find((span) => span.end === run.end);
      if (!first || !last || first === last) continue;
      replacements.push({
        from: first.pos,
        to: last.pos + last.size,
        source: text.slice(run.start, run.end),
        group: run.group,
      });
    }
    return false;
  });
  if (replacements.length === 0) return null;
  const tr = state.tr;
  for (const { from, to, source, group } of replacements.toReversed()) {
    tr.replaceWith(
      from,
      to,
      type.create({
        kind: THREAD_GROUP_CONTEXT_KIND,
        contextId: group.id,
        label: sanitizeComposerContextLabel(group.name, "thread"),
        source,
      }),
    );
  }
  return tr;
}

export const ComposerThreadGroupExtension = Extension.create<
  Record<string, never>,
  { groupOf: GroupOf }
>({
  name: "composer-thread-groups",
  addStorage() {
    return { groupOf: () => null };
  },
  addProseMirrorPlugins() {
    const storage = this.storage;
    return [
      new Plugin({
        appendTransaction: (transactions, _, state) =>
          transactions.some((tr) => tr.docChanged)
            ? mergeThreadGroupRuns(state, storage.groupOf)
            : null,
      }),
    ];
  },
});

export function setComposerThreadGroupResolver(editor: Editor, groupOf: GroupOf): void {
  editor.storage["composer-thread-groups"].groupOf = groupOf;
}

/**
 * Merges what a draft swap or late records left unmerged. It stays out of undo history: undoing it
 * would split the chip, and the plugin would merge it again on the same keystroke.
 */
export function syncComposerThreadGroups(editor: Editor, groupOf: GroupOf): void {
  setComposerThreadGroupResolver(editor, groupOf);
  // A node view's flushSync can run this inside ProseMirror's own update, and a dispatch from
  // there leaves the DOM showing the old chips.
  queueMicrotask(() => {
    if (editor.isDestroyed || editor.view.composing) return;
    const tr = mergeThreadGroupRuns(editor.state, editor.storage["composer-thread-groups"].groupOf);
    if (tr) editor.view.dispatch(tr.setMeta("addToHistory", false));
  });
}
