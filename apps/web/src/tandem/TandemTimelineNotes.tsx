import { use } from "react";

import {
  TimelineRowCtx,
  type TimelineRow,
  type TimelineWorkEntry,
} from "../components/chat/timelineRowContext";
import type { ChatMessage } from "../types";
import { WorkspaceScopeWarningNote, workspaceScopeMismatchPath } from "../workspaceScopeWarningUi";
import { TandemTurnUsage } from "./TandemTurnUsage";

export function TandemAssistantTurnUsage({
  message,
  projectedItem,
}: {
  message: ChatMessage;
  projectedItem: Extract<TimelineRow, { kind: "message" }>["projectedItem"] | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  if (
    projectedItem?.item.type !== "assistant_message" ||
    message.streaming ||
    !ctx.turnUsageMessageIds.has(message.id)
  ) {
    return null;
  }
  const providerTurnId = projectedItem.item.providerTurnId;
  return (
    <TandemTurnUsage
      usage={providerTurnId ? ctx.turnUsageByProviderTurnId.get(providerTurnId) : undefined}
    />
  );
}

export function TandemWorkEntryScopeWarning({ workEntry }: { workEntry: TimelineWorkEntry }) {
  const ctx = use(TimelineRowCtx);
  const usedPath = workspaceScopeMismatchPath({
    worktreePath: ctx.threadWorktreePath,
    itemType: workEntry.itemType,
    toolData: workEntry.toolData,
  });
  return usedPath ? <WorkspaceScopeWarningNote usedPath={usedPath} /> : null;
}
