import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

// apps/web counts these beside uploads; mentions, threads and skills read as part of the text.
const COUNTED_CONTEXT_KINDS = new Set(["terminal", "preview-annotation", "review-comment"]);

/**
 * apps/web SidebarDraftBlock's preview: the draft's first line with its references read as their
 * labels, and how many attachments and context excerpts it carries.
 */
export function unsentDraftSummary(draft: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): { readonly preview: string; readonly attachments: number } {
  const preview =
    assistantCitationsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(draft.text, (reference) => reference.label),
      ),
    )
      .trim()
      .split("\n", 1)[0] ?? "";
  const contexts = new Set(
    collectComposerContextReferences(draft.text)
      .filter((reference) => COUNTED_CONTEXT_KINDS.has(reference.kind))
      .map((reference) => reference.contextId),
  );
  return { preview, attachments: draft.attachments.length + contexts.size };
}
