import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH, type AssistantCitation } from "@t3tools/contracts";
import {
  collectAssistantCitations,
  formatAssistantCitationHref,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";

type AssistantCitationCommentDismissal =
  | { kind: "commit"; comment: string }
  | { kind: "close" }
  | { kind: "keep-open" };

/** Whether a comment draft differs from the saved comment; whitespace at either end does not count. */
export function assistantCitationCommentChanged(draft: string, savedComment: string | undefined) {
  return draft.trim() !== (savedComment ?? "").trim();
}

export function resolveAssistantCitationCommentDismissal({
  reason,
  draft,
  savedComment,
}: {
  reason: string;
  draft: string | null;
  savedComment: string | undefined;
}): AssistantCitationCommentDismissal {
  if (reason === "escape-key" || draft === null) return { kind: "close" };
  if (!assistantCitationCommentChanged(draft, savedComment)) return { kind: "close" };
  if (draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return { kind: "keep-open" };
  return { kind: "commit", comment: draft };
}

/** Stable identity for a citation regardless of its current comment text. */
export function assistantCitationBaseHref(citation: AssistantCitation): string {
  return formatAssistantCitationHref(withAssistantCitationComment(citation, ""));
}

/** 0-based index among citations with `baseHref` for the citation starting at `mdStart`, or null. */
export function findAssistantCitationOccurrenceIndex(
  prompt: string,
  mdStart: number,
  baseHref: string,
): number | null {
  let seen = 0;
  for (const match of collectAssistantCitations(prompt)) {
    if (assistantCitationBaseHref(match.citation) !== baseHref) continue;
    if (match.start === mdStart) return seen;
    seen += 1;
  }
  return null;
}

function findAssistantCitationOccurrence(
  prompt: string,
  baseHref: string,
  occurrenceIndex: number,
) {
  if (occurrenceIndex < 0) return null;
  let seen = 0;
  for (const match of collectAssistantCitations(prompt)) {
    if (assistantCitationBaseHref(match.citation) !== baseHref) continue;
    if (seen === occurrenceIndex) return match;
    seen += 1;
  }
  return null;
}

/** Reads the stored comment for one citation occurrence in a composer prompt, or null if removed. */
export function readStoredAssistantCitationComment(
  prompt: string,
  baseHref: string,
  occurrenceIndex: number,
): string | null {
  const match = findAssistantCitationOccurrence(prompt, baseHref, occurrenceIndex);
  return match ? (match.citation.comment ?? "") : null;
}

/** Updates one citation occurrence's comment inside a composer prompt, or null if absent or too long. */
export function writeStoredAssistantCitationComment(
  prompt: string,
  baseHref: string,
  occurrenceIndex: number,
  comment: string,
): string | null {
  const match = findAssistantCitationOccurrence(prompt, baseHref, occurrenceIndex);
  if (!match) return null;
  const next = withAssistantCitationComment(match.citation, comment);
  if (next.comment !== undefined && next.comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
    return null;
  }
  if (next.comment === match.citation.comment) return prompt;
  return `${prompt.slice(0, match.start)}${serializeAssistantCitation(next)}${prompt.slice(match.end)}`;
}
