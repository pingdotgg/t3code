import type { Editor, EditorEvents } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import {
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
} from "../composer-rich-text-doc";
import {
  type ComposerContextReference,
  formatInlineContextReference,
  inlineContextReferenceReplacement,
} from "../lib/composerContextReferences";
import { ComposerImageHistoryStep, type ComposerImageAddition } from "../composer-image-history";
import { markAsClipboardEdit } from "../composer-undo-grouping";

const INSERTION_ORDER_META = "composerAttachmentInsertionOrder";
let nextInsertionOrder = 0;

export function captureComposerAttachmentInsertion(
  editor: Editor,
  readDraftKey: () => string,
  at?: "caret",
) {
  const order = nextInsertionOrder++;
  const draftKey = readDraftKey();
  let { from, to } = editor.state.selection;
  if (at === "caret") to = from;
  let lost = false;
  let doc = editor.state.doc;
  // Switching threads swaps the draft without a transaction, so positions follow only this
  // draft's edits and carry across a swap back through its unchanged Markdown.
  const followDraft = (current: typeof doc) => {
    if (readDraftKey() !== draftKey) return false;
    if (current === doc) return true;
    const before = serializeEditorDoc(doc);
    const after = serializeEditorDoc(current);
    const carry = (pos: number) =>
      flatToPm(after, markdownToFlat(after, flatToMarkdown(before, pmToFlat(before, pos))));
    lost ||= before.value !== after.value;
    from = carry(from);
    to = carry(to);
    doc = current;
    return true;
  };
  const track = ({ transaction, appendedTransactions }: EditorEvents["transaction"]) => {
    for (const tr of [transaction, ...appendedTransactions]) {
      if (!followDraft(tr.before)) continue;
      doc = tr.doc;
      // Stay before text typed at the paste point, but after an earlier capture's references.
      const insertion: { order: number; from: number; end: number } | undefined =
        tr.getMeta(INSERTION_ORDER_META);
      const followsEarlier = insertion !== undefined && insertion.order < order;
      const start = tr.mapping.mapResult(from, followsEarlier ? 1 : -1);
      const end = tr.mapping.mapResult(to, followsEarlier ? 1 : -1);
      // Replacing the following space maps its start left regardless of association.
      if (followsEarlier && from === to && from === insertion.from) {
        from = to = insertion.end;
        continue;
      }
      // A replacement spanning the paste point (such as a controlled setContent) leaves no
      // position to keep, so the caller falls back to the current caret.
      lost ||= start.deletedAcross || end.deletedAcross;
      from = start.pos;
      to = start.deletedAfter || end.deletedBefore ? from : end.pos;
    }
  };
  editor.on("transaction", track);
  const dispose = () => {
    editor.off("transaction", track);
  };
  return {
    insert: (
      references: ReadonlyArray<ComposerContextReference>,
      imageHistory?: ComposerImageAddition,
    ): boolean => {
      dispose();
      if (editor.isDestroyed || !followDraft(editor.state.doc)) return false;
      if (lost || references.length === 0) return false;
      const nodeType = editor.schema.nodes["composer-context-reference"];
      if (!nodeType) return false;
      const map = serializeEditorDoc(editor.state.doc);
      const edit = inlineContextReferenceReplacement(
        map.value,
        {
          start: flatToMarkdown(map, pmToFlat(map, from)),
          end: flatToMarkdown(map, pmToFlat(map, to)),
        },
        references,
      );
      const { parent } = editor.state.doc.resolve(from);
      const acceptsReference =
        !parent.isTextblock || parent.type.contentMatch.matchType(nodeType) !== null;
      const content = acceptsReference
        ? references.flatMap((reference) => [
            nodeType.create({ ...reference, source: formatInlineContextReference(reference) }),
            editor.schema.text(" "),
          ])
        : [editor.schema.text(edit.text)];
      if (parent.isTextblock && acceptsReference && edit.text.startsWith(" "))
        content.unshift(editor.schema.text(" "));
      const replaceEnd = flatToPm(map, markdownToFlat(map, edit.end));
      const tr = editor.state.tr;
      if (parent.isTextblock && acceptsReference && edit.text.startsWith("\n")) tr.split(from);
      tr.replaceWith(tr.mapping.map(from), tr.mapping.map(replaceEnd), content);
      if (imageHistory) closeHistory(tr).step(new ComposerImageHistoryStep(imageHistory));
      editor.view.dispatch(
        markAsClipboardEdit(tr, "paste").setMeta(INSERTION_ORDER_META, {
          order,
          from,
          end: tr.mapping.map(replaceEnd, 1),
        }),
      );
      return true;
    },
    dispose,
  };
}

export type ComposerAttachmentInsertion = ReturnType<typeof captureComposerAttachmentInsertion>;
