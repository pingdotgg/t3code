import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";

interface CitationChipRange {
  readonly current: string;
  readonly start: number;
  readonly end: number;
}

/** The draft and caret after removing the citation chip at `range` and the space it was added with. */
export function removeCitationChip({ current, start, end }: CitationChipRange) {
  const after = current[end] === " " ? end + 1 : end;
  return { text: current.slice(0, start) + current.slice(after), caret: start };
}

/** The draft and caret after setting the comment of the citation chip at `range`. */
export function commentOnCitationChip(
  range: CitationChipRange,
  citation: AssistantCitation,
  comment: string,
) {
  const { current, start, end } = range;
  const source = serializeAssistantCitation(withAssistantCitationComment(citation, comment));
  const trailingSpace = current[end] === " " ? 1 : 0;
  return {
    text: current.slice(0, start) + source + current.slice(end),
    caret: start + source.length + trailingSpace,
  };
}
