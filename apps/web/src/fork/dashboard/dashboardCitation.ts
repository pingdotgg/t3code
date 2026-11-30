import type { AssistantCitation, ScopedThreadRef } from "@t3tools/contracts";
import { isTaskboardCitation, TASKBOARD_TASK_ID_PREFIX } from "@t3tools/shared/taskboardCitations";
import type { ComponentProps } from "react";

import type { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";

// Historical Dashboard quotes and Taskboard task quotes use reserved message id prefixes, so
// they stay non-navigable and never trigger a timeline history search.
const SLOT_ID_PREFIX = "dashboard-slot-";

export type CiteAssistantText = ComponentProps<typeof AssistantSelectionToolbar>["onCite"];

export function taskboardCitationSourceProps(threadRef: ScopedThreadRef, taskId: string) {
  return {
    "data-assistant-citation-source": `${TASKBOARD_TASK_ID_PREFIX}${taskId}`,
    "data-assistant-citation-environment": threadRef.environmentId,
    "data-assistant-citation-thread": threadRef.threadId,
  };
}

export function isDashboardCitation(citation: AssistantCitation): boolean {
  return citation.messageId.startsWith(SLOT_ID_PREFIX) || isTaskboardCitation(citation);
}

/** The citation the timeline can jump to, or null for a Dashboard or Taskboard quote. */
export function timelineCitation(citation: AssistantCitation | null): AssistantCitation | null {
  return citation !== null && isDashboardCitation(citation) ? null : citation;
}

/**
 * An open comment box re-checks its quoted source only on a DOM mutation inside the viewport,
 * and removing the whole viewport is not one. Making one lets the box see its source is gone.
 */
export function releaseTaskboardCitationViewport(viewport: HTMLElement): void {
  viewport.appendChild(viewport.ownerDocument.createTextNode("")).remove();
}
