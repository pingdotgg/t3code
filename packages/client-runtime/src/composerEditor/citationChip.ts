import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";

/** The draft and caret after setting the comment of the citation chip at `range`. */
export function commentOnCitationChip(
  range: { readonly current: string; readonly start: number; readonly end: number },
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
