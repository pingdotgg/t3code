import {
  isChatReplyTurnItemId,
  isSilentTriggerMessageId,
  type OrchestrationV2TurnItem,
  type TurnItemId,
} from "@t3tools/contracts";

import { chatThreadTagSql, isChatVisibleTurnItem } from "./ChatFilter.ts";

export { chatFindTurnItemSql } from "./ChatHistory.ts";

export const isChatColumnSql = (column: string): string =>
  `CASE WHEN ${chatThreadTagSql(column)} THEN 1 ELSE 0 END`;

export function isCandidate(
  row: {
    readonly sourceItemId: TurnItemId;
    readonly item: { readonly type: OrchestrationV2TurnItem["type"] };
  },
  isChat: boolean,
): boolean {
  if (isChat) {
    return (
      row.item.type === "user_message" ||
      (row.item.type === "assistant_message" && isChatReplyTurnItemId(row.sourceItemId)) ||
      row.item.type === "user_input_request"
    );
  }
  return ["user_message", "assistant_message", "proposed_plan", "user_input_request"].includes(
    row.item.type,
  );
}

export function shouldEmitSegments(item: OrchestrationV2TurnItem, isChat: boolean): boolean {
  if (item.type === "user_message" && isSilentTriggerMessageId(item.messageId)) return false;
  return !isChat || isChatVisibleTurnItem(item, { forLive: false });
}
