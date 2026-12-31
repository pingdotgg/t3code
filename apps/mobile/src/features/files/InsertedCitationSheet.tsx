import { commentOnCitationChip } from "@t3tools/client-runtime/composer-editor/citation-chip";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { resolveComposerChipRange } from "@t3tools/shared/composerInlineTokens";

import { AssistantCitationSheet } from "../../components/AssistantCitationSheet";
import { assistantCitationDraftWithinLimit } from "../../lib/composerContext";
import {
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
  type InsertedComposerCitation,
} from "../../state/use-composer-drafts";

/** Comments on a quote just added to a draft whose composer is behind this screen. */
export function InsertedCitationSheet(props: {
  readonly draftKey: string;
  readonly citation: AssistantCitation;
  readonly inserted: InsertedComposerCitation;
  readonly editable: boolean;
  readonly onClose: () => void;
}) {
  const { draftKey, citation, inserted } = props;
  const liveRange = () =>
    resolveComposerChipRange(inserted.text, getComposerDraftSnapshot(draftKey).text, inserted);
  const withComment = (comment: string) => {
    const range = liveRange();
    return range && commentOnCitationChip(range, citation, comment);
  };
  const write = (text: string, caret: number) => {
    setComposerDraftText(draftKey, text);
    rememberComposerDraftSelection(draftKey, text, { start: caret, end: caret });
  };
  const edits = props.editable
    ? {
        onRemove: () => {
          const range = liveRange();
          if (range) {
            const { current, start, end } = range;
            const after = current[end] === " " ? end + 1 : end;
            write(current.slice(0, start) + current.slice(after), start);
          }
          props.onClose();
        },
        onCommentChange: (comment: string) => {
          const change = withComment(comment);
          if (change) write(change.text, change.caret);
        },
        canChangeComment: (comment: string) => {
          const change = withComment(comment);
          return !change || assistantCitationDraftWithinLimit(change.text);
        },
      }
    : {};
  return <AssistantCitationSheet citation={citation} onClose={props.onClose} {...edits} />;
}
