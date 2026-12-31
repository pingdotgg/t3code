/**
 * The Processes view: every terminal, command, subagent and detached process the society has
 * running, with a live uptime, the thread an agent runs in, and a stop button where it can stop it.
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import { RefreshCwIcon, SquareIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { secondTick } from "@t3tools/client-runtime/clock";
import type { ProcessKind, ProcessStatus, SocietyProcess } from "@t3tools/society/protocol";

import { isElectron } from "../env";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../components/WorkspaceBreadcrumb";
import { usePrimaryEnvironmentId } from "../state/environments";
import { societyActions, useSocietyRefreshOnMount, useSocietyStore } from "./store";
import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  Spinner,
  cn,
} from "./ui";

type ProcessFilter = "all" | ProcessKind;

const FILTERS = [
  { id: "all", label: msg("All") },
  { id: "terminal", label: msg("Terminals") },
  { id: "command", label: msg("Commands") },
  { id: "subagent", label: msg("Subagents") },
  { id: "detached", label: msg("Detached") },
] as const satisfies readonly { readonly id: ProcessFilter; readonly label: string }[];

const KIND_LABEL = {
  terminal: msg("Terminal"),
  command: msg("Command"),
  subagent: msg("Subagent"),
  detached: msg("Detached"),
} satisfies Record<ProcessKind, string>;

const KIND_BADGE = {
  terminal: "info",
  command: "secondary",
  subagent: "success",
  detached: "warning",
} as const satisfies Record<ProcessKind, "info" | "secondary" | "success" | "warning">;

const STATUS_LABEL = {
  running: msg("Running"),
  idle: msg("Idle"),
  stopping: msg("Stopping"),
  exited: msg("Exited"),
} satisfies Record<ProcessStatus, string>;

const STATUS_DOT: Record<ProcessStatus, string> = {
  running: "bg-success",
  idle: "bg-muted-foreground/60",
  stopping: "bg-warning",
  exited: "bg-muted-foreground/30",
};

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function useNowMs(): number {
  return useSyncExternalStore(secondTick.subscribe, secondTick.getSnapshot, secondTick.getSnapshot);
}

function formatUptime(startedAtIso: string, nowMs: number): string {
  const startedMs = Date.parse(startedAtIso);
  if (Number.isNaN(startedMs)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function formatStarted(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function matchesQuery(process: SocietyProcess, needle: string): boolean {
  if (needle.length === 0) return true;
  const haystack = [
    process.label,
    process.command,
    process.cwd ?? "",
    process.project_slug ?? "",
    process.agent_address ?? "",
    process.pid === null ? "" : String(process.pid),
  ];
  return haystack.some((value) => value.toLowerCase().includes(needle));
}

const PROCESSES_POLL_MS = 5_000;

export function ProcessesView() {
  const gt = useGT();
  const m = useMessages();
  const store = useSocietyStore();
  useSocietyRefreshOnMount();
  const environmentId = usePrimaryEnvironmentId();
  const nowMs = useNowMs();
  const [filter, setFilter] = useState<ProcessFilter>("all");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls live terminal/command/subagent state while ProcessesView is open
  useEffect(() => {
    const timer = setInterval(() => {
      void societyActions.refresh();
    }, PROCESSES_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  const processes = store.snapshot?.processes ?? [];
  const runningCount = processes.filter((process) => process.status === "running").length;
  const needle = query.trim().toLowerCase();
  const visible = processes.filter(
    (process) => (filter === "all" || process.kind === filter) && matchesQuery(process, needle),
  );

  const refresh = () => {
    setRefreshing(true);
    setActionError(null);
    void societyActions.refresh().finally(() => setRefreshing(false));
  };

  const stop = (id: string) => {
    setStoppingIds((previous) => new Set(previous).add(id));
    setActionError(null);
    void societyActions
      .stopProcess(id)
      .then((result) => {
        if (!result.stopped) {
          setActionError(
            gt`Could not stop that process; it may have already exited or cannot be stopped here.`,
          );
          void societyActions.refresh();
        }
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() =>
        setStoppingIds((previous) => {
          const next = new Set(previous);
          next.delete(id);
          return next;
        }),
      );
  };

  const countFor = (id: ProcessFilter): number =>
    id === "all" ? processes.length : processes.filter((process) => process.kind === id).length;

  const body =
    store.snapshot === null ? (
      store.error !== null ? (
        <div
          role="alert"
          className="flex flex-col items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/8 p-4 text-sm"
        >
          <p className="text-destructive">
            {gt`Could not load processes: ${{ error: store.error }}`}
          </p>
          <Button size="sm" variant="outline" onClick={refresh}>
            {gt`Try again`}
          </Button>
        </div>
      ) : (
        <p role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner size="sm" tone="muted" aria-hidden />
          {gt`Loading processes…`}
        </p>
      )
    ) : visible.length === 0 ? (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyTitle>{gt`No processes running`}</EmptyTitle>
          <EmptyDescription>
            {processes.length === 0
              ? gt`Terminals, commands, subagents and detached processes the society starts will appear here.`
              : gt`Nothing matches these filters.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    ) : (
      <ul className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60 bg-card/40">
        {visible.map((process) => (
          <ProcessRow
            key={process.id}
            process={process}
            nowMs={nowMs}
            environmentId={environmentId}
            stopping={stoppingIds.has(process.id)}
            onStop={stop}
          />
        ))}
      </ul>
    );

  return (
    <main className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Processes breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">{gt`Processes`}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <Badge variant={runningCount > 0 ? "success" : "outline"} size="sm">
          {gt`${{ count: runningCount }} running`}
        </Badge>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          <Button size="sm" variant="outline" disabled={refreshing} onClick={refresh}>
            {refreshing ? (
              <Spinner size="sm" tone="muted" aria-hidden />
            ) : (
              <RefreshCwIcon aria-hidden className="size-3.5" />
            )}
            {gt`Refresh`}
          </Button>
        </div>
      </WorkspacePageHeader>
      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
            <div className="flex items-center gap-1.5 overflow-x-auto">
              {FILTERS.map((option) => {
                const active = filter === option.id;
                const count = countFor(option.id);
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(option.id)}
                    className={cn(
                      "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      active
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-border/60 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    {m(option.label)}
                    <span className="tabular-nums text-muted-foreground">{count}</span>
                  </button>
                );
              })}
            </div>
            <div className="min-w-0 sm:ms-auto sm:w-64">
              <Input
                type="search"
                size="sm"
                aria-label={gt`Search processes`}
                placeholder={gt`Search label, command, folder, or address`}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          </div>
          {actionError !== null ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
            >
              {actionError}
            </div>
          ) : null}
          {body}
        </WorkspacePageContainer>
      </div>
    </main>
  );
}

function ProcessRow({
  process,
  nowMs,
  environmentId,
  stopping,
  onStop,
}: {
  readonly process: SocietyProcess;
  readonly nowMs: number;
  readonly environmentId: ReturnType<typeof usePrimaryEnvironmentId>;
  readonly stopping: boolean;
  readonly onStop: (id: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const status = process.status;
  const busy = stopping || status === "stopping";
  const uptime = formatUptime(process.started_at, nowMs);
  const threadId = process.t3_thread_id;

  return (
    <li className="flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4 sm:px-4">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Badge variant={KIND_BADGE[process.kind]} size="sm">
            {m(KIND_LABEL[process.kind])}
          </Badge>
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[status])} />
            {m(STATUS_LABEL[status])}
          </span>
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {process.label.length > 0 ? process.label : process.command}
          </span>
        </div>
        <code className="block truncate rounded-md bg-muted/40 px-2 py-1 font-mono text-xs text-foreground/90">
          {process.command}
        </code>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {process.cwd !== null ? (
            <span className="min-w-0 max-w-full truncate font-mono">{process.cwd}</span>
          ) : null}
          {process.project_slug !== null ? (
            <Badge variant="outline" size="sm">
              {process.project_slug}
            </Badge>
          ) : null}
          {process.agent_address !== null ? (
            threadId !== null && environmentId !== null ? (
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: threadId as ThreadId }}
                className="rounded-sm font-mono text-primary underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {process.agent_address}
              </Link>
            ) : (
              <span className="font-mono text-foreground/80">{process.agent_address}</span>
            )
          ) : null}
          {process.pid !== null ? (
            <span className="tabular-nums">{gt`PID ${{ pid: process.pid }}`}</span>
          ) : null}
          <span>{gt`Started ${{ when: formatStarted(process.started_at) }}`}</span>
          {status !== "exited" && uptime.length > 0 ? (
            <span className="tabular-nums">{gt`Up ${{ uptime }}`}</span>
          ) : null}
        </div>
      </div>
      {process.can_stop ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy || status === "exited"}
          onClick={() => onStop(process.id)}
        >
          {busy ? (
            <Spinner size="sm" tone="muted" aria-hidden />
          ) : (
            <SquareIcon aria-hidden className="size-3" />
          )}
          {busy ? gt`Stopping` : gt`Stop`}
        </Button>
      ) : null}
    </li>
  );
}
