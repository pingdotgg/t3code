import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link, useLocation } from "@tanstack/react-router";
import { memo } from "react";

import { cn } from "../../lib/utils";
import { useDescendantSubagentShells, useQuietThreadShell } from "../../state/entities";
import { buildThreadRouteParams, isThreadRoutePathname } from "../../threadRoutes";
import { collectTaskWorkers, groupWorkersByParent } from "../tasks/tasks.logic";
import { TaskStatus, TruncatedText, WorkerTag } from "../tasks/TaskPresentation";
import { useSidebarMobile } from "../ui/sidebar";

const DEPTH_PADDING = ["ps-6", "ps-9", "ps-12"] as const;

function SidebarWorkerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly depth: number;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const shell = useQuietThreadShell(ref);
  const active = useLocation({
    select: (location) => isThreadRoutePathname(location.pathname, ref),
  });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (shell === null) return null;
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
          DEPTH_PADDING[Math.min(props.depth, DEPTH_PADDING.length - 1)],
          active
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <TaskStatus shell={shell} compact />
        <TruncatedText
          text={shell.title}
          render={<span dir="auto" className="min-w-0 flex-1 truncate" />}
        />
        <WorkerTag />
      </Link>
    </li>
  );
}

/** The workers a manager thread started, nested under its sidebar row. */
export const SidebarWorkerRows = memo(function SidebarWorkerRows(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const descendants = useDescendantSubagentShells(
    scopeThreadRef(props.environmentId, props.threadId),
  );
  if (descendants.length === 0) return null;
  const workers = collectTaskWorkers(
    props.threadId,
    groupWorkersByParent(descendants, (thread) => thread),
  );
  return workers.map(({ thread, depth }) => (
    <SidebarWorkerRow
      key={thread.id}
      environmentId={props.environmentId}
      threadId={thread.id}
      depth={depth}
    />
  ));
});
