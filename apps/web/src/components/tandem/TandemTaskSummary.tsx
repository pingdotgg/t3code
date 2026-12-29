import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { TANDEM_TASK_STATUS_LABELS, tandemPrLabel } from "@t3tools/client-runtime/tandem-tasks";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemTask, TandemTaskStatus } from "@t3tools/contracts/desktopControl";
import { Link } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import type { ComponentProps } from "react";

import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useQuietThreadShellSelector } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";

const STATUS_VARIANTS: Record<TandemTaskStatus, ComponentProps<typeof Badge>["variant"]> = {
  "waiting-on-user": "warning",
  "waiting-on-thread": "info",
  open: "secondary",
  blocked: "error",
  done: "success",
};

/** A Tandem task's status, title, linked threads and linked pull requests. */
export function TandemTaskSummary({
  task,
  environmentId,
  showNote = false,
  onOpenThread,
}: {
  readonly task: TandemTask;
  readonly environmentId: EnvironmentId;
  readonly showNote?: boolean;
  readonly onOpenThread?: () => void;
}) {
  const m = useMessages();
  const openPrLink = useOpenPrLink();
  return (
    <>
      <div className="flex items-start gap-2">
        <Badge size="sm" variant={STATUS_VARIANTS[task.status]}>
          {m(TANDEM_TASK_STATUS_LABELS[task.status])}
        </Badge>
        <span dir="auto" className="min-w-0 flex-1 text-sm break-words">
          {task.title}
        </span>
      </div>
      {showNote && task.note ? (
        <p dir="auto" className="text-xs break-words text-muted-foreground">
          {task.note}
        </p>
      ) : null}
      {task.threadIds.map((threadId) => (
        <TaskThreadLink
          key={threadId}
          environmentId={environmentId}
          threadId={ThreadId.make(threadId)}
          onOpen={onOpenThread}
        />
      ))}
      {task.prLinks.map((url) => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noreferrer"
          dir="ltr"
          className="truncate text-xs text-primary hover:underline"
          onClick={(event) => openPrLink(event, url)}
        >
          {tandemPrLabel(url)}
        </a>
      ))}
    </>
  );
}

function TaskThreadLink({
  environmentId,
  threadId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpen: (() => void) | undefined;
}) {
  const ref = scopeThreadRef(environmentId, threadId);
  const title = useQuietThreadShellSelector(ref, (shell) => shell?.title ?? null);
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="truncate text-xs text-primary hover:underline"
      dir="auto"
      onClick={onOpen}
    >
      {title ?? threadId}
    </Link>
  );
}
