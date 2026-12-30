/**
 * The chat header badge for a thread owned by a society agent. Non-society threads render nothing,
 * so ordinary T3 threads keep their native header untouched.
 */

import { useGT } from "gt-react";
import { BellIcon, CheckIcon } from "lucide-react";

import { societyActions, useSocietyAgentByThread, useSocietyState } from "./store";
import { Badge, Button, cn } from "./ui";

export function SocietyThreadBadge({ threadId }: { readonly threadId: string | null | undefined }) {
  const gt = useGT();
  const agent = useSocietyAgentByThread(threadId);
  const snapshot = useSocietyState();
  if (agent === null) return null;

  const notification =
    threadId && snapshot
      ? (snapshot.notifications.find((candidate) => candidate.t3_thread_id === threadId) ?? null)
      : null;
  const working = !agent.settled && (agent.activity === "working" || agent.activity === "waiting");
  const roleLabel =
    agent.plan_todo_id !== null
      ? gt`Plan`
      : agent.kind === "master"
        ? gt`Master`
        : agent.kind === "project"
          ? gt`Project`
          : gt`Specialist`;
  const canSettle = agent.kind === "specialist" && !agent.settled;

  return (
    <div className="flex min-w-0 items-center gap-1.5" data-society-thread-badge={agent.address}>
      <span className="flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-card px-1.5 py-0.5">
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            working ? "bg-primary ring-2 ring-primary/20" : "bg-muted-foreground/40",
          )}
        />
        <span className="min-w-0 max-w-40 truncate font-mono text-xs text-foreground">
          {agent.address}
        </span>
        <Badge variant="secondary" size="sm" className="shrink-0">
          {roleLabel}
        </Badge>
      </span>
      {notification !== null ? (
        <span className="flex min-w-0 items-center gap-1 rounded-md border border-primary/40 bg-primary/5 px-1.5 py-0.5">
          <BellIcon aria-hidden className="size-3 shrink-0 text-primary" />
          <span className="max-w-40 truncate text-xs text-foreground">{notification.headline}</span>
          <button
            type="button"
            aria-label={gt`Dismiss`}
            onClick={() => void societyActions.dismissNotification({ id: notification.id })}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <CheckIcon aria-hidden className="size-3" />
          </button>
        </span>
      ) : null}
      {canSettle ? (
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0"
          onClick={() => {
            void societyActions.settleAgent(agent.id, true).catch(() => {});
          }}
        >
          {gt`Settle`}
        </Button>
      ) : null}
    </div>
  );
}
