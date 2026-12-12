import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Link, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams, isThreadRoutePathname } from "../../threadRoutes";
import { isThreadBusy, taskSessions, type Task, type TaskSession } from "../tasks/tasks.logic";
import { TaskStatus, TruncatedText } from "../tasks/TaskPresentation";
import { useSidebarMobile } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const DEPTH_PADDING = ["ps-6", "ps-9", "ps-12"] as const;

/** A ring that fills as the task's sessions finish. */
export function TaskProgressRing(props: { readonly task: Task }) {
  const gt = useGT();
  const sessions = taskSessions(props.task);
  const total = sessions.length;
  const done = sessions.filter(({ shell }) => !isThreadBusy(shell)).length;
  const circumference = 2 * Math.PI * 5;
  return (
    <SharedTooltipTrigger
      render={<span className="flex shrink-0 items-center text-primary" />}
      label={
        total === 0
          ? gt({ context: "sidebar task progress" })`No sessions yet`
          : gt({ context: "sidebar task progress" })`${{ done }} of ${{ total }} sessions done`
      }
    >
      <svg aria-hidden viewBox="0 0 14 14" className="size-3.5 -rotate-90">
        <circle
          cx="7"
          cy="7"
          r="5"
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.4}
          strokeWidth={2}
        />
        {/* A round cap draws a dot even at zero length. */}
        {done === 0 ? null : (
          <circle
            cx="7"
            cy="7"
            r="5"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeDasharray={`${(circumference * done) / total} ${circumference}`}
          />
        )}
      </svg>
    </SharedTooltipTrigger>
  );
}

/** The tinted block with a start-edge rail that holds a task row and its sessions. */
export const TASK_BLOCK_CLASS_NAME =
  "relative rounded-md bg-primary/6 before:pointer-events-none before:absolute before:z-20 before:inset-y-1 before:start-0 before:w-0.5 before:rounded-full before:bg-primary";

function SidebarTaskSessionRow(props: { readonly session: TaskSession }) {
  const { shell, depth } = props.session;
  const ref = scopeThreadRef(shell.environmentId, shell.id);
  const active = useLocation({
    select: (location) => isThreadRoutePathname(location.pathname, ref),
  });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <li className="list-none">
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(ref)}
        aria-current={active ? "page" : undefined}
        onClick={() => {
          if (isMobile) setOpenMobile(false);
        }}
        className={cn(
          "flex h-7 min-w-0 items-center gap-1.5 rounded-md pe-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          DEPTH_PADDING[Math.min(depth, DEPTH_PADDING.length - 1)],
          active
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <TruncatedText
          text={shell.title}
          render={<span dir="auto" className="min-w-0 flex-1 truncate" />}
        />
        <TaskStatus shell={shell} />
      </Link>
    </li>
  );
}

/** The task's forks, workers and subtasks inside its sidebar block; each opens its thread. */
export function SidebarTaskSessions(props: { readonly task: Task }) {
  const sessions = taskSessions(props.task);
  if (sessions.length === 0) return null;
  return (
    <ul className="pb-1">
      {sessions.map((session) => (
        <SidebarTaskSessionRow key={session.shell.id} session={session} />
      ))}
    </ul>
  );
}
