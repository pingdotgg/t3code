import type { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t2code/contracts/orchestrationV2";
import type { SpacePageId } from "@t2code/contracts/spaces";
import { PAGE_REFERENCES_MAX } from "../PageSessions.ts";

export interface PageReferences {
  readonly threadId: ThreadId;
  readonly messageId: string;
  readonly pageIds: readonly SpacePageId[];
}

/** The pages a finished user message pointed at through page or block context, or null. */
export const pageReferencesOf = (
  event: OrchestrationV2DomainEvent,
  environmentId: EnvironmentId,
): PageReferences | null => {
  if (event.type !== "message.updated") return null;
  const message = event.payload;
  if (message.role !== "user" || message.streaming || message.context === undefined) return null;
  const pageIds = new Set<SpacePageId>();
  for (const record of message.context.records) {
    if (
      (record.kind === "page" || record.kind === "block") &&
      "pageId" in record &&
      record.environmentId === environmentId
    )
      pageIds.add(record.pageId);
    if (pageIds.size === PAGE_REFERENCES_MAX) break;
  }
  return pageIds.size === 0
    ? null
    : { threadId: message.threadId, messageId: message.id, pageIds: [...pageIds] };
};
