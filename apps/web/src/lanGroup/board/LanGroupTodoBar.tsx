import type { LanGroupId, LanGroupSnapshot, LanGroupTaskId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BellDotIcon,
  BotIcon,
  ClipboardCheckIcon,
  ListChecksIcon,
  ListTodoIcon,
} from "lucide-react";

import { requestMessageFocus } from "../shell/mentionAlerts";
import { type TodoItem, todoItems } from "./lanGroupBoard.logic";
import { usePendingAiRequests } from "./localAi";

/**
 * "Waiting for you" at the top of the group page: jobs my AI waits for my yes on, reviews for
 * me, drafts I confirm as the owner, and my own tasks that can start. A click goes to the card in
 * the chat or to the task on the board.
 */
export function LanGroupTodoBar({
  groupId,
  snapshot,
  onOpenTask,
}: {
  readonly groupId: LanGroupId;
  readonly snapshot: LanGroupSnapshot;
  readonly onOpenTask: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const items = todoItems(snapshot, usePendingAiRequests());
  if (items.length === 0) return null;

  const open = (item: TodoItem) => {
    if (item.kind === "review" || item.kind === "task") {
      onOpenTask(item.taskId);
      return;
    }
    const card = snapshot.messages.find((message) =>
      item.kind === "draft"
        ? message.card?.type === "task-draft" && message.card.draftId === item.draftId
        : message.card?.type === "task-progress" && message.card.taskId === item.taskId,
    );
    if (card !== undefined) requestMessageFocus(groupId, card.id);
    else if (item.kind === "approve") onOpenTask(item.taskId);
  };

  return (
    <div
      role="region"
      aria-label={gt("Waiting for you", { $context: "things in a LAN group the user must act on" })}
      className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-4 py-1.5"
    >
      <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-warning-foreground">
        <BellDotIcon aria-hidden className="size-3.5" />
        {gt("Waiting for you · {count}", { count: items.length })}
      </span>
      {items.map((item) => {
        const Icon =
          item.kind === "approve"
            ? BotIcon
            : item.kind === "review"
              ? ClipboardCheckIcon
              : item.kind === "draft"
                ? ListChecksIcon
                : ListTodoIcon;
        const label =
          item.kind === "approve"
            ? gt("Accept “{title}” for your AI", { title: item.title })
            : item.kind === "review"
              ? gt("Review “{title}”", { title: item.title })
              : item.kind === "draft"
                ? gt("Confirm the draft “{title}”", { title: item.title })
                : gt("Do “{title}”", { title: item.title });
        return (
          <button
            key={item.kind === "draft" ? item.draftId : `${item.kind}:${item.taskId}`}
            type="button"
            onClick={() => open(item)}
            className="flex max-w-72 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
