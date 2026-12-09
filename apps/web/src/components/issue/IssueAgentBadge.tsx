import { useGT } from "gt-react";
import { BotIcon, CheckCheckIcon, MessageCircleQuestionIcon } from "lucide-react";

import { cn } from "~/lib/utils";

import type { AgentBadge } from "./issueAgent.logic";

/** What the item's linked agent threads are doing, as an icon beside words. */
export function IssueAgentBadge({ badge, className }: { badge: AgentBadge; className?: string }) {
  const gt = useGT();
  const Icon =
    badge === "waiting"
      ? MessageCircleQuestionIcon
      : badge === "running"
        ? BotIcon
        : CheckCheckIcon;
  return (
    <span
      data-agent-badge={badge}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded px-1",
        badge === "waiting" ? "bg-warning-surface text-foreground" : "bg-muted",
        className,
      )}
    >
      <Icon aria-hidden className="size-3" />
      {badge === "waiting"
        ? gt`Waiting on you`
        : badge === "running"
          ? gt`Agent running`
          : gt`Agent done`}
    </span>
  );
}
