import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, type ForkBotQueueEntry, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale } from "gt-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useForkBotQueue, useForkBots } from "~/state/forkBots";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ForkBotIcon } from "../Sidebar.forkBots";
import {
  type ForkBotQueueDueState,
  forkBotQueueDueState,
  formatForkBotQueueDue,
  sortForkBotQueue,
} from "./ForkBotQueue.logic";

const DUE_CLASS: Record<ForkBotQueueDueState, string> = {
  overdue: "text-destructive-foreground",
  soon: "text-warning-foreground",
  later: "text-muted-foreground",
};

/** fork: bots. Every decision and act the bots are waiting on, decisions first, by due date. */
export function ForkBotQueue(props: { readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const queue = useForkBotQueue(props.environmentId);
  const { environmentId } = props;
  if (environmentId === null || queue.data === null) {
    return (
      <p className="px-4 py-3 text-xs text-muted-foreground">
        {queue.error ?? gt`Loading the queue…`}
      </p>
    );
  }
  const entries = sortForkBotQueue(queue.data.entries);
  if (entries.length === 0) {
    return (
      <p className="px-4 py-3 text-xs text-muted-foreground">
        {gt`No bot is waiting on you for a decision or an act.`}
      </p>
    );
  }
  return (
    <ul data-testid="fork-bot-queue" className="divide-y divide-border/60">
      {entries.map((entry) => (
        <ForkBotQueueRow
          key={`${entry.threadId}:${entry.item.id}`}
          environmentId={environmentId}
          entry={entry}
        />
      ))}
    </ul>
  );
}

function ForkBotQueueRow(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: ForkBotQueueEntry;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const now = useNowMinute();
  const bot =
    useForkBots(props.environmentId)?.bots.find(
      (candidate) => candidate.id === props.entry.botId,
    ) ?? null;
  const { item } = props.entry;
  return (
    <li>
      <button
        type="button"
        data-queue-item={item.id}
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(props.environmentId, ThreadId.make(props.entry.threadId)),
            ),
          })
        }
        className="flex w-full cursor-pointer flex-col gap-1 px-4 py-2.5 text-start hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="text-sm text-foreground">{item.summary}</span>
        <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span
            className={cn(
              "shrink-0 font-semibold uppercase text-2xs",
              item.kind === "decide" && "text-foreground",
            )}
          >
            {item.kind === "decide"
              ? gt({ context: "a decision only the user can make" })`Decide`
              : gt({ context: "an act only the user can do" })`Do`}
          </span>
          <span className="shrink-0 font-mono">{item.id}</span>
          <span className="flex min-w-0 items-center gap-1">
            <ForkBotIcon bot={bot} className="size-3.5" />
            <span className="truncate">{bot?.name ?? props.entry.botId}</span>
          </span>
          {item.due === undefined ? null : (
            <span
              className={cn(
                "ms-auto shrink-0 tabular-nums",
                // The minute tick is a UTC time with its `Z` cut off.
                DUE_CLASS[forkBotQueueDueState(item.due, Date.parse(`${now}Z`))],
              )}
            >
              {formatForkBotQueueDue(item.due, locale)}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}
