import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { threadHandoffClosesComposer } from "../state/peerLinks.ts";
import { resolveThreadOrigin } from "../threadOrigin.ts";
import { leadingBoundary } from "./inlineContextReferences.ts";

export function subagentCitationParent(thread: EnvironmentThreadShell | null) {
  if (!thread) return null;
  const origin = resolveThreadOrigin(thread, thread.environmentId);
  return origin?.kind === "subagent" ? origin.ref : null;
}

export function subagentCitationTitle(thread: EnvironmentThreadShell | null) {
  return subagentCitationParent(thread) ? thread?.title : undefined;
}

export function canReceiveParentCitation(parent: EnvironmentThreadShell | null) {
  return (
    parent !== null &&
    parent.deletedAt === null &&
    parent.archivedAt === null &&
    !isProviderNativeSubagentThread(parent.source) &&
    !threadHandoffClosesComposer(parent.handoff)
  );
}

export function assistantCitationDraftWithinLimit(text: string): boolean {
  return (
    text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS &&
    expandAssistantCitationsForProvider(text).length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  );
}

// A selection left behind in another composer must never replace part of that draft.
export function appendAssistantCitation(draft: string, citation: AssistantCitation) {
  // Keep an unfinished code block intact and the quote editable outside it.
  const last =
    draft.includes("```") || draft.includes("~~~")
      ? composerCodeBlockRanges(draft).at(-1)
      : undefined;
  const at = last?.open ? last.start : draft.length;
  const next =
    draft.slice(0, at) +
    leadingBoundary(draft, at) +
    serializeAssistantCitation(citation) +
    (at === draft.length ? " " : "\n" + draft.slice(at));
  return assistantCitationDraftWithinLimit(next) ? next : null;
}
