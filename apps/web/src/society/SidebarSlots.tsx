/**
 * Society slots that mount inside T3 Code's sidebar: the pinned Master / Board / Processes nav,
 * the floating needs-attention cards, and the All projects / Working agents drawers.
 */

import { useLocation, useRouter } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  NotificationKind,
  SocietyAgent,
  SocietyNotification,
  SocietyProject,
  Todo,
  TodoPhase,
  TodoView,
} from "@t3tools/society/protocol";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  AlertCircleIcon,
  BotIcon,
  CheckIcon,
  FolderIcon,
  LayoutGridIcon,
  SquareIcon,
  StarIcon,
} from "lucide-react";
import { useState } from "react";

import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { societyActions, useSocietyState } from "./store";
import { Badge, cn } from "./ui";

const SIDEBAR_ROW_CLASS =
  "group flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground";
const SIDEBAR_ROW_ACTIVE_CLASS = "bg-sidebar-row-active text-sidebar-foreground";
const ICON_BUTTON_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const INLINE_ACTION_CLASS =
  "inline-flex h-5 items-center rounded-sm border border-border bg-card px-1.5 text-3xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function useSocietyNavigation() {
  const router = useRouter();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const openThread = (threadId: string | null | undefined) => {
    if (!threadId || primaryEnvironmentId === null) return;
    const threadRef = scopeThreadRef(primaryEnvironmentId, threadId as ThreadId);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const openPath = (path: string) => {
    void router.history.push(path);
  };
  return { openThread, openPath };
}

function RelativeTime({ iso, className }: { readonly iso: string; readonly className: string }) {
  const state = useRelativeTimeState(iso);
  if (state.status !== "relative") return null;
  return <span className={className}>{state.label}</span>;
}

function todoPhaseOf(todo: Todo): TodoPhase | null {
  const phase = (todo as Partial<TodoView>).phase;
  return typeof phase === "string" ? phase : null;
}

function countOpenTodos(todos: readonly Todo[]): number {
  let count = 0;
  for (const todo of todos) {
    if (todo.state === "open" || todoPhaseOf(todo) === "needs") count += 1;
  }
  return count;
}

function isAgentLive(agent: SocietyAgent | null): boolean {
  return (
    agent !== null &&
    !agent.settled &&
    (agent.activity === "working" || agent.activity === "waiting")
  );
}

function notificationTone(kind: NotificationKind): string {
  switch (kind) {
    case "blocked":
    case "error":
    case "breaker":
      return "border-destructive/40 bg-destructive/5";
    case "decision":
    case "approval":
      return "border-primary/40 bg-primary/5";
    case "done":
    case "fyi":
    case "system":
      return "border-border bg-card";
  }
}

function notificationBadgeVariant(
  kind: NotificationKind,
): "error" | "success" | "warning" | "info" | "secondary" {
  switch (kind) {
    case "blocked":
    case "error":
    case "breaker":
      return "error";
    case "done":
      return "success";
    case "approval":
      return "warning";
    case "decision":
      return "info";
    case "fyi":
    case "system":
      return "secondary";
  }
}

function projectAgentFor(
  project: SocietyProject,
  agentsById: ReadonlyMap<string, SocietyAgent>,
  agents: readonly SocietyAgent[],
): SocietyAgent | null {
  if (project.project_agent_id !== null) {
    const linked = agentsById.get(project.project_agent_id);
    if (linked) return linked;
  }
  return (
    agents.find(
      (agent) => agent.kind === "project" && agent.t3_project_id === project.t3_project_id,
    ) ?? null
  );
}

function NotificationCard({
  notification,
  address,
  onOpen,
}: {
  readonly notification: SocietyNotification;
  readonly address: string;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const kindLabel =
    notification.kind === "decision"
      ? gt`Decision`
      : notification.kind === "blocked"
        ? gt`Blocked`
        : notification.kind === "done"
          ? gt`Done`
          : notification.kind === "fyi"
            ? gt`FYI`
            : notification.kind === "approval"
              ? gt`Approval`
              : notification.kind === "error"
                ? gt`Error`
                : notification.kind === "breaker"
                  ? gt`Breaker`
                  : gt`System`;
  return (
    <div
      className={cn(
        "group relative rounded-lg border px-2.5 py-2 transition-colors",
        notificationTone(notification.kind),
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-mono text-3xs font-medium text-sidebar-muted-foreground">
            {address}
          </span>
          <Badge
            variant={notificationBadgeVariant(notification.kind)}
            size="sm"
            className="shrink-0"
          >
            {kindLabel}
          </Badge>
          <RelativeTime
            iso={notification.created_at}
            className="shrink-0 text-3xs tabular-nums text-sidebar-muted-foreground"
          />
        </span>
        <span className="line-clamp-2 text-xs leading-4 text-sidebar-foreground">
          {notification.headline}
        </span>
      </button>
      <button
        type="button"
        aria-label={gt`Dismiss`}
        onClick={() => void societyActions.dismissNotification({ id: notification.id })}
        className="absolute end-1 top-1 inline-flex size-5 items-center justify-center rounded-sm bg-card/90 text-sidebar-muted-foreground opacity-0 transition-opacity hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover:opacity-100"
      >
        <CheckIcon aria-hidden className="size-3" />
      </button>
    </div>
  );
}

/**
 * Hides non-settled `master`, specialists, and plan chats from T3's main list so they live in
 * their dedicated sidebar homes while keeping active project agents and all settled threads.
 */
export function useFilterSocietySidebarThreads<
  T extends { readonly id: string; readonly settledAt: unknown; readonly settledOverride: unknown },
>(threads: readonly T[]): readonly T[] {
  const snapshot = useSocietyState();
  if (snapshot === null || snapshot.agents.length === 0) return threads;
  const hiddenThreadIds = new Set<string>();
  for (const agent of snapshot.agents) {
    if (agent.settled) continue;
    if (agent.kind === "master" || agent.kind === "specialist" || agent.plan_todo_id !== null) {
      hiddenThreadIds.add(agent.t3_thread_id);
    }
  }
  if (hiddenThreadIds.size === 0) return threads;
  return threads.filter((thread) => {
    const isSettled = thread.settledOverride === "settled" || thread.settledAt !== null;
    if (isSettled) return true;
    return !hiddenThreadIds.has(thread.id);
  });
}

export function SocietySidebarTopNav() {
  const gt = useGT();
  const snapshot = useSocietyState();
  const location = useLocation();
  const { openThread, openPath } = useSocietyNavigation();
  const master = snapshot?.master ?? null;
  const openCount = countOpenTodos(snapshot?.todos ?? []);
  const runningProcesses = (snapshot?.processes ?? []).filter(
    (process) => process.status === "running" || process.status === "stopping",
  ).length;
  const boardActive = location.pathname === "/board";
  const processesActive = location.pathname === "/processes";
  const masterActive = master !== null && location.pathname.endsWith(`/${master.t3_thread_id}`);

  const openMaster = async () => {
    if (master !== null) {
      openThread(master.t3_thread_id);
      return;
    }
    try {
      const { agent } = await societyActions.bootstrapMaster();
      openThread(agent.t3_thread_id);
    } catch {
      // The store surfaces the failure as state.error.
    }
  };

  return (
    <nav aria-label={gt`Society`} className="flex flex-col gap-0.5 px-1.5">
      <button
        type="button"
        onClick={() => void openMaster()}
        aria-current={masterActive ? "page" : undefined}
        className={cn(SIDEBAR_ROW_CLASS, masterActive && SIDEBAR_ROW_ACTIVE_CLASS)}
      >
        <StarIcon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">{gt`Master`}</span>
        {master !== null ? (
          <RelativeTime
            iso={master.updated_at}
            className="shrink-0 text-3xs tabular-nums text-sidebar-muted-foreground"
          />
        ) : null}
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            isAgentLive(master) ? "bg-primary ring-2 ring-primary/20" : "bg-sidebar-foreground/25",
          )}
        />
      </button>
      <button
        type="button"
        onClick={() => openPath("/board")}
        aria-current={boardActive ? "page" : undefined}
        className={cn(SIDEBAR_ROW_CLASS, boardActive && SIDEBAR_ROW_ACTIVE_CLASS)}
      >
        <LayoutGridIcon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">{gt`Board`}</span>
        {openCount > 0 ? (
          <span className="shrink-0 rounded-sm bg-sidebar-foreground/10 px-1.5 text-3xs font-medium tabular-nums">
            {openCount}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        onClick={() => openPath("/processes")}
        aria-current={processesActive ? "page" : undefined}
        className={cn(SIDEBAR_ROW_CLASS, processesActive && SIDEBAR_ROW_ACTIVE_CLASS)}
      >
        <ActivityIcon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">{gt`Processes`}</span>
        {runningProcesses > 0 ? (
          <span className="shrink-0 rounded-sm bg-sidebar-foreground/10 px-1.5 text-3xs font-medium tabular-nums">
            {runningProcesses}
          </span>
        ) : null}
      </button>
    </nav>
  );
}

export function SocietyNeedsAttentionSection() {
  const gt = useGT();
  const snapshot = useSocietyState();
  const { openThread } = useSocietyNavigation();
  if (snapshot === null) return null;
  const notifications = snapshot.notifications;
  const heldMessages = snapshot.heldMessages;
  if (notifications.length === 0 && heldMessages.length === 0) return null;
  const agentsById = new Map(snapshot.agents.map((agent) => [agent.id, agent]));

  return (
    <section className="flex flex-col gap-1.5 px-1.5 py-1">
      {notifications.map((notification) => {
        const agent = agentsById.get(notification.agent_id);
        return (
          <NotificationCard
            key={notification.id}
            notification={notification}
            address={agent?.address ?? notification.t3_thread_id}
            onOpen={() => openThread(notification.t3_thread_id)}
          />
        );
      })}
      {heldMessages.map((message) => (
        <div
          key={message.id}
          className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/5 px-2.5 py-2"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircleIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
            <span className="min-w-0 flex-1 truncate font-mono text-3xs font-medium text-sidebar-muted-foreground">
              {message.from} → {message.to}
            </span>
          </div>
          <p className="line-clamp-2 text-xs leading-4 text-sidebar-foreground">{message.body}</p>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                void societyActions.releaseHeldMessage(message.id).catch(() => {});
              }}
              className={INLINE_ACTION_CLASS}
            >
              {gt`Release`}
            </button>
            <button
              type="button"
              onClick={() => {
                void societyActions.cancelHeldMessage(message.id).catch(() => {});
              }}
              className={INLINE_ACTION_CLASS}
            >
              {gt`Cancel`}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

export function SocietyBottomDrawers({ className }: { readonly className?: string | undefined }) {
  const gt = useGT();
  const snapshot = useSocietyState();
  const { openThread } = useSocietyNavigation();
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [workingOpen, setWorkingOpen] = useState(false);
  if (snapshot === null) return null;

  const projects = snapshot.projects;
  const agentsById = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  const projectByT3Id = new Map(projects.map((project) => [project.t3_project_id, project]));
  const workingAgents = snapshot.agents.filter(
    (agent) =>
      agent.kind === "specialist" &&
      agent.plan_todo_id === null &&
      !agent.settled &&
      (agent.activity === "working" || agent.activity === "waiting"),
  );

  return (
    <div className={cn("flex flex-col", className)}>
      <div className="mx-0.5">
        <CollapsibleSectionHeader
          expanded={projects.length > 0 ? projectsOpen : undefined}
          onClick={projects.length > 0 ? () => setProjectsOpen((open) => !open) : undefined}
          accessory={<span className="font-normal tabular-nums">{projects.length}</span>}
        >
          {gt`All projects`}
        </CollapsibleSectionHeader>
      </div>
      {projectsOpen && projects.length > 0 ? (
        <ul className="flex flex-col gap-0.5 px-1.5 pb-1">
          {projects.map((project) => {
            const agent = projectAgentFor(project, agentsById, snapshot.agents);
            return (
              <li key={project.t3_project_id}>
                <button
                  type="button"
                  disabled={agent === null}
                  onClick={() => {
                    if (agent !== null) openThread(agent.t3_thread_id);
                  }}
                  className={cn(SIDEBAR_ROW_CLASS, agent === null && "cursor-default opacity-64")}
                >
                  <FolderIcon aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-left">
                    {project.name || project.slug}
                  </span>
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      isAgentLive(agent) ? "bg-primary" : "bg-sidebar-foreground/20",
                    )}
                  />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="mx-0.5">
        <CollapsibleSectionHeader
          expanded={workingAgents.length > 0 ? workingOpen : undefined}
          onClick={workingAgents.length > 0 ? () => setWorkingOpen((open) => !open) : undefined}
          accessory={<span className="font-normal tabular-nums">{workingAgents.length}</span>}
        >
          {gt`Working agents`}
        </CollapsibleSectionHeader>
      </div>
      {workingOpen && workingAgents.length > 0 ? (
        <ul className="flex flex-col gap-0.5 px-1.5 pb-1">
          {workingAgents.map((agent) => {
            const project = agent.t3_project_id
              ? projectByT3Id.get(agent.t3_project_id)
              : undefined;
            return (
              <li key={agent.id} className="group flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => openThread(agent.t3_thread_id)}
                  className={cn(SIDEBAR_ROW_CLASS, "min-w-0 flex-1")}
                >
                  <BotIcon aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-left font-mono">
                    {agent.address}
                  </span>
                  {project ? (
                    <Badge variant="outline" size="sm" className="shrink-0">
                      {project.slug}
                    </Badge>
                  ) : null}
                </button>
                <button
                  type="button"
                  aria-label={gt`Stop`}
                  onClick={() => {
                    void societyActions.stopAgent(agent.id).catch(() => {});
                  }}
                  className={cn(
                    ICON_BUTTON_CLASS,
                    "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                  )}
                >
                  <SquareIcon aria-hidden className="size-3" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
