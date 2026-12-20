import { type Editor, Extension } from "@tiptap/core";
import type { ComposerContextId, ThreadGroup } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  sanitizeComposerContextLabel,
  THREAD_GROUP_CONTEXT_KIND,
  threadGroupReferenceRuns,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { Mark, type Node as ProseMirrorNode, type NodeType } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Plugin } from "@tiptap/pm/state";

type GroupOf = (contextId: ComposerContextId) => ThreadGroup | null | undefined;

declare module "@tiptap/core" {
  interface Storage {
    "composer-thread-groups": { groupOf: GroupOf };
  }
}

interface ChildSpan {
  readonly node: ProseMirrorNode;
  readonly pos: number;
  readonly start: number;
  readonly end: number;
}

function groupAtom(type: NodeType, group: ThreadGroup, source: string, marks: readonly Mark[]) {
  return type.create(
    {
      kind: THREAD_GROUP_CONTEXT_KIND,
      contextId: group.id,
      label: sanitizeComposerContextLabel(group.name, "thread"),
      source,
    },
    null,
    marks,
  );
}

// Code shows a reference as its literal source, so a code-marked chip never joins a group.
const inCode = (marks: readonly Mark[]) => marks.some((mark) => mark.type.spec.code === true);

/** The group a chip's source still forms as a whole, or null once it no longer holds together. */
function wholeRunGroup(source: string, groupOf: GroupOf) {
  const [run, ...rest] = threadGroupReferenceRuns(source, groupOf);
  return run && rest.length === 0 && run.start === 0 && run.end === source.length
    ? run.group
    : null;
}

/** A group chip that no longer resolves goes back to the thread chips and spaces its source holds. */
function expandedNodes(type: NodeType, node: ProseMirrorNode) {
  const source = String(node.attrs.source);
  const nodes: ProseMirrorNode[] = [];
  let offset = 0;
  for (const reference of collectComposerContextReferences(source)) {
    const between = source.slice(offset, reference.start);
    if (between) nodes.push(type.schema.text(between, node.marks));
    nodes.push(
      type.create(
        {
          kind: reference.kind,
          contextId: reference.contextId,
          label: reference.label,
          source: reference.source,
        },
        null,
        node.marks,
      ),
    );
    offset = reference.end;
  }
  return nodes;
}

/**
 * Keeps each run of thread chips from one group as a single group chip, and splits a group chip
 * whose threads no longer share a group. Every chip's source keeps its references, so the prompt
 * never changes. A run merges only when its chips and spaces carry the same marks.
 */
export function reconcileThreadGroups(state: EditorState, groupOf: GroupOf): Transaction | null {
  const type = state.schema.nodes["composer-context-reference"];
  if (!type) return null;
  const tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type !== type || node.attrs.kind !== THREAD_GROUP_CONTEXT_KIND) return;
    const group = inCode(node.marks) ? null : wholeRunGroup(String(node.attrs.source), groupOf);
    const label = group && sanitizeComposerContextLabel(group.name, "thread");
    if (!group) {
      tr.replaceWith(
        tr.mapping.map(pos),
        tr.mapping.map(pos + node.nodeSize),
        expandedNodes(type, node),
      );
    } else if (group.id !== node.attrs.contextId || label !== node.attrs.label) {
      tr.setNodeMarkup(tr.mapping.map(pos), undefined, {
        ...node.attrs,
        contextId: group.id,
        label,
      });
    }
  });
  const replacements: Array<{ from: number; to: number; node: ProseMirrorNode }> = [];
  tr.doc.descendants((block, blockPos) => {
    if (!block.isTextblock) return true;
    let threadChips = 0;
    block.forEach((child) => {
      if (child.type === type && String(child.attrs.kind).startsWith("thread")) threadChips += 1;
    });
    if (threadChips < 2) return false;
    let text = "";
    const spans: ChildSpan[] = [];
    let previous: ProseMirrorNode | null = null;
    block.forEach((child, offset) => {
      // A change of formatting ends a run too, so **A** B C still groups B and C.
      if (previous && !Mark.sameSet(previous.marks, child.marks)) text += "\n";
      previous = child;
      // Any other atom or a line break ends a run.
      const piece = child.isText
        ? child.text!
        : child.type === type
          ? String(child.attrs.source)
          : "\n";
      spans.push({
        node: child,
        pos: blockPos + 1 + offset,
        start: text.length,
        end: text.length + piece.length,
      });
      text += piece;
    });
    for (const run of threadGroupReferenceRuns(text, groupOf)) {
      const inRun = spans.filter((span) => span.start >= run.start && span.end <= run.end);
      const first = inRun[0];
      const last = inRun.at(-1);
      if (!first || !last || first === last || first.start !== run.start || last.end !== run.end) {
        continue;
      }
      if (inCode(first.node.marks)) continue;
      replacements.push({
        from: first.pos,
        to: last.pos + last.node.nodeSize,
        node: groupAtom(type, run.group, text.slice(run.start, run.end), first.node.marks),
      });
    }
    return false;
  });
  for (const { from, to, node } of replacements.toReversed()) tr.replaceWith(from, to, node);
  return tr.docChanged ? tr : null;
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
    const { editor, storage } = this;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // Chips never change under an IME. ProseMirror tags the flush after compositionend
            // as composition too, so reconcile once it settles.
            compositionend: (view) => {
              setTimeout(() => {
                if (view.isDestroyed || view.composing) return;
                const tr = reconcileThreadGroups(view.state, storage.groupOf);
                if (tr) view.dispatch(tr.setMeta("addToHistory", false));
              });
              return false;
            },
          },
        },
        appendTransaction: (transactions, _, state) =>
          !editor.view.composing && transactions.some((tr) => tr.docChanged)
            ? reconcileThreadGroups(state, storage.groupOf)
            : null,
      }),
    ];
  },
});

export function setComposerThreadGroupResolver(editor: Editor, groupOf: GroupOf): void {
  editor.storage["composer-thread-groups"].groupOf = groupOf;
}

/**
 * Reconciles what a draft swap, late records or a group change left behind. It stays out of undo
 * history: undoing it would only be reconciled again on the next keystroke.
 */
export function syncComposerThreadGroups(editor: Editor, groupOf: GroupOf): void {
  setComposerThreadGroupResolver(editor, groupOf);
  // A node view's flushSync can run this inside ProseMirror's own update, and a dispatch from
  // there leaves the DOM showing the old chips.
  queueMicrotask(() => {
    if (editor.isDestroyed || editor.view.composing) return;
    const tr = reconcileThreadGroups(
      editor.state,
      editor.storage["composer-thread-groups"].groupOf,
    );
    if (tr) editor.view.dispatch(tr.setMeta("addToHistory", false));
  });
}

/**
 * Takes one thread out of the group chip at `pos`. The plugin then turns a chip left with one
 * thread back into a plain thread chip.
 */
export function removeThreadFromGroup(
  state: EditorState,
  pos: number,
  threadId: string,
): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (node?.attrs.kind !== THREAD_GROUP_CONTEXT_KIND) return null;
  const contextId = toKindScopedComposerContextId("thread", threadId);
  const kept = collectComposerContextReferences(String(node.attrs.source)).filter(
    (reference) => reference.contextId !== contextId,
  );
  if (kept.length === 0) return null;
  return state.tr.setNodeMarkup(pos, undefined, {
    ...node.attrs,
    source: kept.map((reference) => reference.source).join(" "),
  });
}

export function removeThreadFromGroupChip(editor: Editor, pos: number, threadId: string): void {
  const tr = removeThreadFromGroup(editor.state, pos, threadId);
  if (tr) editor.view.dispatch(tr);
}
