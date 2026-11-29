import type { AssistantCitation } from "@t3tools/contracts";
import type { ComponentProps } from "react";

import type { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";

// Historical Dashboard quotes from saved threads use a reserved message id prefix, so they stay
// non-navigable and never trigger a timeline history search.
const SLOT_ID_PREFIX = "dashboard-slot-";

export type CiteAssistantText = ComponentProps<typeof AssistantSelectionToolbar>["onCite"];

export function isDashboardCitation(citation: AssistantCitation): boolean {
  return citation.messageId.startsWith(SLOT_ID_PREFIX);
}

/** The citation the timeline can jump to, or null for a historical Dashboard quote. */
export function timelineCitation(citation: AssistantCitation | null): AssistantCitation | null {
  return citation !== null && isDashboardCitation(citation) ? null : citation;
}
