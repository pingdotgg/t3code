import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  clearAllInFlightItems,
  clearInFlightItem,
  formatInFlightElapsed,
  restoreClearedInFlightItems,
  selectInFlightSnapshot,
  type InFlightEnvironmentInput,
  type InFlightItem,
  type InFlightStatus,
} from "@t3tools/client-runtime/state/in-flight";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

const STATUS_BADGE: Record<InFlightStatus, { readonly variant: "warning" | "info" | "outline" }> = {
  "needs-you": { variant: "warning" },
  running: { variant: "info" },
  waiting: { variant: "outline" },
};

function useInFlightNowMs(override: number | undefined): number {
  const [nowMs, setNowMs] = useState(() => override ?? Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the elapsed-time display in step with the wall clock timer while mounted
  useEffect(() => {
    if (override !== undefined) {
      return;
    }
    const interval = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, [override]);
  return override ?? nowMs;
}

function statusLabel(status: InFlightStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "needs-you":
      return gt("Needs you");
    case "running":
      return gt("Running");
    case "waiting":
      return gt("Waiting");
  }
}

function InFlightRow(props: {
  readonly item: InFlightItem;
  readonly elapsed: string;
  readonly onClear: () => void;
}) {
  const { item } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const open = () => {
    if (item.kind === "workflow" && item.workflowRunId !== null) {
      void navigate({
        to: "/workflows",
        search: { env: item.environmentId, run: item.workflowRunId },
      });
      return;
    }
    if (item.kind === "scheduled-task" && item.scheduledTaskId !== null && item.threadId === null) {
      void navigate({
        to: "/settings/scheduled-tasks",
        search: { environmentId: item.environmentId, taskId: item.scheduledTaskId },
      });
      return;
    }
    if (item.threadId !== null) {
      if (item.botId !== null) {
        void navigate({
          to: "/bots",
          search: { env: item.environmentId, bot: item.botId, thread: item.threadId },
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(item.environmentId, item.threadId)),
      });
      return;
    }
    if (item.kind === "scheduled-task" && item.scheduledTaskId !== null) {
      void navigate({
        to: "/settings/scheduled-tasks",
        search: { environmentId: item.environmentId, taskId: item.scheduledTaskId },
      });
    }
  };
  return (
    <li className="flex items-center gap-2 px-2 py-1">
      <Badge size="sm" variant={STATUS_BADGE[item.status].variant}>
        {statusLabel(item.status, gt)}
      </Badge>
      <button
        type="button"
        onClick={open}
        className="min-w-0 flex-1 truncate text-left text-xs font-medium hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        {item.title}
      </button>
      <span className="max-w-48 truncate text-2xs text-muted-foreground">
        {item.reason ?? gt("Unknown")}
      </span>
      <span className="shrink-0 text-2xs text-muted-foreground">{props.elapsed}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt("Clear {title}", { title: item.title })}
        onClick={props.onClear}
      >
        <XIcon className="size-3" />
      </Button>
    </li>
  );
}

/**
 * Read-only roll-up of active runs already loaded in this client. Clearing is local and
 * reversible; nothing here talks to a server.
 */
export function InFlightPanel(props: {
  readonly environments: ReadonlyArray<InFlightEnvironmentInput>;
  readonly nowMs?: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMs = useInFlightNowMs(props.nowMs);
  const [cleared, setCleared] = useState<Record<string, string>>({});
  const snapshot = selectInFlightSnapshot(props.environments, {
    nowMs,
    clearedSignatures: cleared,
    resolve: messages,
  });
  const visible = snapshot.counts.total;
  const clearedCount = snapshot.counts.cleared;

  return (
    <div className="rounded-xl border border-border/60 bg-card/40">
      <Collapsible defaultOpen>
        <div className="flex items-center gap-2 px-3 py-2">
          <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform [[data-panel-open]_&]:rotate-0 [[data-panel-closed]_&]:-rotate-90" />
            <span className="text-xs font-semibold">
              <T>In-flight</T>
            </span>
          </CollapsibleTrigger>
          {snapshot.counts.needsYou > 0 ? (
            <Badge size="sm" variant="warning">
              {gt("Needs you {count}", { count: snapshot.counts.needsYou })}
            </Badge>
          ) : null}
          {snapshot.counts.running > 0 ? (
            <Badge size="sm" variant="info">
              {gt("Running {count}", { count: snapshot.counts.running })}
            </Badge>
          ) : null}
          {snapshot.counts.waiting > 0 ? (
            <Badge size="sm" variant="outline">
              {gt("Waiting {count}", { count: snapshot.counts.waiting })}
            </Badge>
          ) : null}
          {visible > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                setCleared((current) => clearAllInFlightItems(current, snapshot.items))
              }
            >
              <T>Clear all</T>
            </Button>
          ) : null}
          {clearedCount > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setCleared(restoreClearedInFlightItems())}
            >
              <RotateCcwIcon className="size-3" />
              {gt("Restore cleared ({count})", { count: clearedCount })}
            </Button>
          ) : null}
        </div>
        <CollapsiblePanel>
          {visible === 0 ? (
            <div className="flex items-center gap-2 border-t border-border/50 px-3 py-3">
              <p className="flex-1 text-center text-2xs text-muted-foreground">
                <T>No active runs in loaded data</T>
              </p>
            </div>
          ) : (
            <div className="border-t border-border/50 px-1 py-1">
              {snapshot.groups.map((environment) => (
                <div key={environment.environmentId}>
                  {snapshot.groups.length > 1 ? (
                    <p className="px-2 pt-1.5 text-2xs font-semibold text-muted-foreground">
                      {environment.label}
                    </p>
                  ) : null}
                  {environment.projects.map((project) => (
                    <div key={project.key}>
                      <p className="px-2 pt-1.5 text-2xs font-medium text-muted-foreground">
                        {project.projectTitle ?? gt("Unknown project")}
                      </p>
                      {project.bots.map((bot) => (
                        <div key={bot.key}>
                          {bot.botId !== null ? (
                            <p className="px-2 pt-1 text-2xs text-muted-foreground/80">
                              {bot.botName ?? gt("Unknown")}
                            </p>
                          ) : null}
                          <ul>
                            {bot.items.map((item) => (
                              <InFlightRow
                                key={item.key}
                                item={item}
                                elapsed={formatInFlightElapsed(item.elapsedMs, messages)}
                                onClear={() =>
                                  setCleared((current) => clearInFlightItem(current, item))
                                }
                              />
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          <div
            className={cn(
              "flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 pb-2 pt-1 text-2xs text-muted-foreground/80",
              visible > 0 && "border-t border-border/40",
            )}
          >
            <span className="min-w-0 flex-1">
              <T>
                Only work already loaded in this client shows here; disconnected environments and
                hidden runs are not covered.
              </T>
            </span>
            <Link to="/bots" className="underline underline-offset-2 hover:text-foreground">
              <T>Bots</T>
            </Link>
            <Link to="/workflows" className="underline underline-offset-2 hover:text-foreground">
              <T>Workflows</T>
            </Link>
            <Link
              to="/settings/scheduled-tasks"
              className="underline underline-offset-2 hover:text-foreground"
            >
              <T>Automations</T>
            </Link>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
