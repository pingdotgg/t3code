import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import {
  collectAssistantCitations,
  formatAssistantCitationHref,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";

import {
  formatInlineContextReference,
  type ComposerContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";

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

function assistantCitationBaseHref(citation: AssistantCitation): string {
  return formatAssistantCitationHref(withAssistantCitationComment(citation, ""));
}

/**
 * One citation among identical siblings in a stored prompt. Stored markdown has no node ids, so
 * a change in the sibling count invalidates it rather than retargeting a surviving sibling.
 */
export type AssistantCitationOccurrence = {
  readonly baseHref: string;
  readonly index: number;
  readonly count: number;
};

function matchingCitations(prompt: string, baseHref: string) {
  return collectAssistantCitations(prompt).filter(
    (match) => assistantCitationBaseHref(match.citation) === baseHref,
  );
}

/** The occurrence of `citation` whose markdown starts at `mdStart` in `prompt`, or null. */
export function findAssistantCitationOccurrence(
  prompt: string,
  mdStart: number,
  citation: AssistantCitation,
): AssistantCitationOccurrence | null {
  const baseHref = assistantCitationBaseHref(citation);
  const matches = matchingCitations(prompt, baseHref);
  const index = matches.findIndex((match) => match.start === mdStart);
  return index === -1 ? null : { baseHref, index, count: matches.length };
}

function locateAssistantCitationOccurrence(
  prompt: string,
  occurrence: AssistantCitationOccurrence,
) {
  const matches = matchingCitations(prompt, occurrence.baseHref);
  return matches.length === occurrence.count ? (matches[occurrence.index] ?? null) : null;
}

/** The stored comment of `occurrence` in `prompt`, or null once it can no longer be identified. */
export function readStoredAssistantCitationComment(
  prompt: string,
  occurrence: AssistantCitationOccurrence,
): string | null {
  const match = locateAssistantCitationOccurrence(prompt, occurrence);
  return match ? (match.citation.comment ?? "") : null;
}

/** `prompt` with `occurrence`'s comment replaced, or null if it is gone or the comment too long. */
export function writeStoredAssistantCitationComment(
  prompt: string,
  occurrence: AssistantCitationOccurrence,
  comment: string,
): string | null {
  const match = locateAssistantCitationOccurrence(prompt, occurrence);
  if (!match) return null;
  const next = withAssistantCitationComment(match.citation, comment);
  if (next.comment !== undefined && next.comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
    return null;
  }
  if (next.comment === match.citation.comment) return prompt;
  return `${prompt.slice(0, match.start)}${serializeAssistantCitation(next)}${prompt.slice(match.end)}`;
}

/**
 * `prompt` with `reference` inserted immediately after `occurrence` (and any already-adjacent
 * voice recordings belonging to it), or null if the citation occurrence can no longer be identified.
 */
export function insertStoredAssistantCitationAudio(
  prompt: string,
  occurrence: AssistantCitationOccurrence,
  reference: ComposerContextReference,
  voiceContextIds?: ReadonlySet<string>,
): string | null {
  const match = locateAssistantCitationOccurrence(prompt, occurrence);
  if (!match) return null;
  let insertEnd = match.end;
  for (const existing of collectComposerContextReferences(prompt)) {
    if (existing.start < insertEnd) continue;
    const isVoiceRef =
      existing.kind === "file" &&
      (voiceContextIds ? voiceContextIds.has(existing.contextId) : existing.label === "Voice");
    if (!isVoiceRef || !/^ *$/.test(prompt.slice(insertEnd, existing.start))) break;
    insertEnd = existing.end;
  }
  const token = formatInlineContextReference(reference);
  const after = prompt.slice(insertEnd);
  const trailing = after.length === 0 ? " " : /^\s/.test(after) ? "" : " ";
  return `${prompt.slice(0, insertEnd)} ${token}${trailing}${after}`;
}
