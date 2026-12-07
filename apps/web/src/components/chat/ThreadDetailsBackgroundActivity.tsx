import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isActiveSubagentStatus,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleIcon,
  Loader2Icon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useQuietThreadProjection } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { deriveThreadPendingBackgroundTasks } from "../ChatView.logic";
import { Button } from "../ui/button";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const SUBAGENTS_EXPANDED_KEY = "t3:thread-details-subagents-expanded";
const BG_TASKS_EXPANDED_KEY = "t3:thread-details-bg-tasks-expanded";
const INITIAL_VISIBLE_ROWS = 8;
const PAGE_INCREMENT = 12;

function readExpandedFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeExpandedFlag(key: string, expanded: boolean): void {
  try {
    window.localStorage.setItem(key, expanded ? "1" : "0");
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  return line;
}

function SubagentStatusIcon({ status }: { readonly status: RuntimeSubagent["status"] }) {
  if (isActiveSubagentStatus(status)) {
    return <Loader2Icon aria-hidden className="size-3.5 shrink-0 animate-spin text-primary" />;
  }
  if (status === "idle") {
    return <CircleIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/70" />;
  }
  if (status === "completed") {
    return <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />;
  }
  return <AlertCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />;
}

export function ThreadDetailsSubagents({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const [expanded, setExpanded] = useState(() => readExpandedFlag(SUBAGENTS_EXPANDED_KEY));
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ROWS);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const subagents = [...projectedSubagentsToRuntime(projection?.subagents ?? [])].toSorted(
    (left, right) => {
      const leftActive = isActiveSubagentStatus(left.status) ? 0 : 1;
      const rightActive = isActiveSubagentStatus(right.status) ? 0 : 1;
      if (leftActive !== rightActive) return leftActive - rightActive;
      return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    },
  );

  if (subagents.length === 0) return null;

  const activeCount = subagents.filter((agent) => isActiveSubagentStatus(agent.status)).length;
  const visible = subagents.slice(0, visibleCount);
  const hiddenCount = subagents.length - visible.length;

  const toggle = () => {
    setExpanded((previous) => {
      const next = !previous;
      writeExpandedFlag(SUBAGENTS_EXPANDED_KEY, next);
      return next;
    });
  };

  const handleSelect = (agent: RuntimeSubagent) => {
    if (agent.childThreadId) {
      openSideThread({
        threadRef: scopeThreadRef(environmentId, agent.childThreadId as ThreadId),
        panelRef: threadRef,
        intent: "primary",
        navigate: (nextRef) =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(nextRef),
          }),
      });
      return;
    }
    if (!expanded) {
      setExpanded(true);
      writeExpandedFlag(SUBAGENTS_EXPANDED_KEY, true);
      setSelectedId(agent.id);
      return;
    }
    setSelectedId((previous) => (previous === agent.id ? null : agent.id));
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-subagents-heading"
      title={gt`Subagents`}
      actions={
        <Button
          variant="ghost-muted"
          size="micro"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse subagents` : gt`Expand subagents`}
          onClick={toggle}
        >
          {activeCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-2xs font-medium text-primary tabular-nums">
              <Loader2Icon aria-hidden className="size-2.5 animate-spin" />
              {activeCount}
            </span>
          ) : null}
          <span className="rounded-full bg-muted/70 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground tabular-nums">
            {subagents.length}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
          />
        </Button>
      }
    >
      {expanded ? (
        <div className="flex flex-col gap-0.5">
          <ul className="m-0 flex max-h-64 list-none flex-col overflow-y-auto p-0 text-xs">
            {visible.map((agent) => {
              const title = formatSubagentDisplayTitle(agent.title || agent.role || agent.id);
              const isSelected = selectedId === agent.id;
              return (
                <li key={agent.id} className="flex flex-col">
                  <button
                    type="button"
                    onClick={() => handleSelect(agent)}
                    className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.07]"
                  >
                    <SubagentStatusIcon status={agent.status} />
                    <span className="min-w-0 flex-1 truncate text-foreground/90">{title}</span>
                    {isActiveSubagentStatus(agent.status) && agent.lastToolName ? (
                      <span className="shrink-0 truncate max-w-20 text-3xs text-muted-foreground">
                        {agent.lastToolName}
                      </span>
                    ) : null}
                  </button>
                  {isSelected ? (
                    <div className="mx-2.5 mb-1.5 flex flex-col gap-1 rounded-md border border-border/60 bg-background/50 p-2 text-2xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-medium text-foreground/80 capitalize">
                          {agent.status}
                        </span>
                        {agent.model ? <span>{agent.model}</span> : null}
                      </div>
                      {agent.progress ? (
                        <p className="line-clamp-3 break-words text-foreground/80">
                          {agent.progress}
                        </p>
                      ) : null}
                      {agent.error ? (
                        <p className="line-clamp-3 break-words text-destructive">{agent.error}</p>
                      ) : agent.result ? (
                        <p className="line-clamp-4 break-words text-foreground/80">
                          {agent.result}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => setVisibleCount((count) => count + PAGE_INCREMENT)}
              className="cursor-pointer rounded-lg px-2.5 py-1 text-left text-xs text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.07]"
            >
              {(() => {
                const moreCount = Math.min(hiddenCount, PAGE_INCREMENT);
                return moreCount === 1
                  ? gt`Show 1 more subagent`
                  : gt`Show ${{ count: moreCount }} more subagents`;
              })()}
            </button>
          ) : null}
        </div>
      ) : activeCount > 0 ? (
        <div className="flex flex-col gap-0.5 text-xs">
          {subagents
            .filter((agent) => isActiveSubagentStatus(agent.status))
            .slice(0, 2)
            .map((agent) => (
              <button
                key={agent.id}
                type="button"
                onClick={() => handleSelect(agent)}
                className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.07]"
              >
                <SubagentStatusIcon status={agent.status} />
                <span className="min-w-0 flex-1 truncate text-foreground/85">
                  {formatSubagentDisplayTitle(agent.title || agent.role || agent.id)}
                </span>
              </button>
            ))}
        </div>
      ) : null}
    </ThreadDetailsSection>
  );
}

interface BackgroundTaskRow {
  readonly id: string;
  readonly title: string;
  readonly command: string | null;
  readonly output: string | null;
  readonly outputOmitted: boolean;
  readonly status: "running" | "completed" | "failed";
  readonly exitCode: number | null;
  readonly updatedAtMs: number;
}

export function ThreadDetailsBackgroundTasks({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const [expanded, setExpanded] = useState(() => readExpandedFlag(BG_TASKS_EXPANDED_KEY));
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ROWS);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const tasks: readonly BackgroundTaskRow[] = (() => {
    if (!projection) return [];
    const pending = deriveThreadPendingBackgroundTasks(projection).filter(
      (entry) => entry.kind !== "subagent",
    );
    const pendingItemIds = new Set<string>();
    const pendingNativeIds = new Set<string>();
    for (const entry of pending) {
      if (entry.itemId) pendingItemIds.add(String(entry.itemId));
      pendingNativeIds.add(entry.taskId);
      if (entry.nativeItemId) pendingNativeIds.add(entry.nativeItemId);
    }
    const rows: BackgroundTaskRow[] = [];
    const seenItemIds = new Set<string>();
    const seenNativeIds = new Set<string>();

    for (const item of projection.turnItems) {
      if (item.type !== "command_execution") continue;
      const itemIdStr = String(item.id);
      seenItemIds.add(itemIdStr);
      const nativeId = item.nativeItemRef?.nativeId ?? null;
      if (nativeId) seenNativeIds.add(nativeId);
      const isPending =
        pendingItemIds.has(itemIdStr) ||
        pendingNativeIds.has(itemIdStr) ||
        (nativeId !== null && pendingNativeIds.has(nativeId));
      const isLive = isPending || item.status === "running" || item.status === "pending";
      const isFailed =
        !isLive &&
        (item.status === "failed" ||
          item.status === "cancelled" ||
          (item.exitCode !== undefined && item.exitCode !== 0) ||
          item.outputIndicatesFailure === true);
      const command = item.input.trim() || null;
      const title = item.title?.trim() || (command ? firstLine(command) : "") || gt`Command`;
      const updatedAtMs =
        typeof item.updatedAt === "string"
          ? Date.parse(item.updatedAt)
          : item.updatedAt.epochMilliseconds;
      rows.push({
        id: itemIdStr,
        title,
        command,
        output: item.output?.trim() || null,
        outputOmitted: item.outputOmitted === true,
        status: isLive ? "running" : isFailed ? "failed" : "completed",
        exitCode: item.exitCode ?? null,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
      });
    }

    for (const entry of pending) {
      const matched =
        (entry.itemId !== undefined && seenItemIds.has(String(entry.itemId))) ||
        seenItemIds.has(entry.taskId) ||
        seenNativeIds.has(entry.taskId) ||
        (entry.nativeItemId !== undefined && seenNativeIds.has(entry.nativeItemId));
      if (matched) continue;
      const commandText = entry.command?.trim() || null;
      const pendingTitle =
        (commandText ? firstLine(commandText) : "") || entry.description?.trim() || entry.taskId;
      rows.push({
        id: `pending:${entry.taskId}`,
        title: pendingTitle,
        command: commandText,
        output: null,
        outputOmitted: false,
        status: "running",
        exitCode: null,
        updatedAtMs: Number.MAX_SAFE_INTEGER,
      });
    }

    return rows.toSorted((left, right) => {
      const leftRank = left.status === "running" ? 0 : 1;
      const rightRank = right.status === "running" ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return right.updatedAtMs - left.updatedAtMs;
    });
  })();

  if (tasks.length === 0) return null;

  const runningCount = tasks.filter((task) => task.status === "running").length;
  const visible = tasks.slice(0, visibleCount);
  const hiddenCount = tasks.length - visible.length;

  const toggle = () => {
    setExpanded((previous) => {
      const next = !previous;
      writeExpandedFlag(BG_TASKS_EXPANDED_KEY, next);
      return next;
    });
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-bg-tasks-heading"
      title={gt`Background Tasks`}
      actions={
        <Button
          variant="ghost-muted"
          size="micro"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse background tasks` : gt`Expand background tasks`}
          onClick={toggle}
        >
          {runningCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-2xs font-medium text-primary tabular-nums">
              <Loader2Icon aria-hidden className="size-2.5 animate-spin" />
              {runningCount}
            </span>
          ) : null}
          <span className="rounded-full bg-muted/70 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground tabular-nums">
            {tasks.length}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
          />
        </Button>
      }
    >
      {expanded ? (
        <div className="flex flex-col gap-0.5">
          <ul className="m-0 flex max-h-64 list-none flex-col overflow-y-auto p-0 text-xs">
            {visible.map((task) => {
              const isSelected = selectedId === task.id;
              return (
                <li key={task.id} className="flex flex-col">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedId((previous) => (previous === task.id ? null : task.id))
                    }
                    className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.07]"
                  >
                    {task.status === "running" ? (
                      <Loader2Icon
                        aria-hidden
                        className="size-3.5 shrink-0 animate-spin text-primary"
                      />
                    ) : (
                      <TerminalIcon
                        aria-hidden
                        className={cn(
                          "size-3.5 shrink-0",
                          task.status === "failed"
                            ? "text-destructive"
                            : "text-muted-foreground/80",
                        )}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate text-foreground/90">{task.title}</span>
                  </button>
                  {isSelected ? (
                    <div className="mx-2.5 mb-1.5 flex flex-col gap-1 rounded-md border border-border/60 bg-background/50 p-2 text-2xs text-muted-foreground">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            "font-medium capitalize",
                            task.status === "running"
                              ? "text-primary"
                              : task.status === "failed"
                                ? "text-destructive"
                                : "text-success",
                          )}
                        >
                          {task.status}
                        </span>
                        {task.exitCode !== null ? (
                          <span className="tabular-nums">
                            {gt`exit ${{ code: task.exitCode }}`}
                          </span>
                        ) : null}
                      </div>
                      {task.command ? (
                        <code className="block max-h-16 overflow-y-auto rounded bg-muted/40 px-1.5 py-1 font-mono text-3xs break-all text-foreground/85">
                          {task.command}
                        </code>
                      ) : null}
                      {task.output ? (
                        <pre className="m-0 max-h-24 overflow-y-auto rounded bg-muted/30 px-1.5 py-1 font-mono text-3xs whitespace-pre-wrap break-words text-muted-foreground">
                          {task.output.slice(-600)}
                        </pre>
                      ) : task.outputOmitted ? (
                        <span className="text-3xs italic text-muted-foreground/80">
                          {gt`Output available in transcript.`}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => setVisibleCount((count) => count + PAGE_INCREMENT)}
              className="cursor-pointer rounded-lg px-2.5 py-1 text-left text-xs text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.07]"
            >
              {(() => {
                const moreCount = Math.min(hiddenCount, PAGE_INCREMENT);
                return moreCount === 1
                  ? gt`Show 1 more task`
                  : gt`Show ${{ count: moreCount }} more tasks`;
              })()}
            </button>
          ) : null}
        </div>
      ) : runningCount > 0 ? (
        <div className="flex flex-col gap-0.5 text-xs">
          {tasks
            .filter((task) => task.status === "running")
            .slice(0, 2)
            .map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={toggle}
                className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.07]"
              >
                <Loader2Icon aria-hidden className="size-3.5 shrink-0 animate-spin text-primary" />
                <span className="min-w-0 flex-1 truncate text-foreground/85">{task.title}</span>
              </button>
            ))}
        </div>
      ) : null}
    </ThreadDetailsSection>
  );
}
