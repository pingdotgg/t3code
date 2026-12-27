import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatProgressEta } from "@t3tools/shared/progressReporter";
import { useGT } from "gt-react";
import { ActivityIcon, CheckCircle2Icon, XCircleIcon, XIcon } from "lucide-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function ThreadProgressBar({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.progressTasks({ environmentId, input: { threadId } }),
  );
  const dismiss = useAtomCommand(serverEnvironment.dismissProgressTask, { reportFailure: false });

  const tasks = query.data?.tasks ?? [];
  if (tasks.length === 0) return null;

  return (
    <div className="mb-2 space-y-1.5" role="region" aria-label={gt`Active progress`}>
      {tasks.slice(0, 3).map((task) => {
        const eta = formatProgressEta(task.etaSeconds);
        const pct = task.percent;
        const isDone = task.state === "completed";
        const isError = task.state === "error";
        return (
          <div
            key={task.id}
            className="rounded-lg border border-border/70 bg-card/85 px-3 py-2 text-xs shadow-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {isDone ? (
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                ) : isError ? (
                  <XCircleIcon className="size-3.5 shrink-0 text-destructive" />
                ) : (
                  <ActivityIcon className="size-3.5 shrink-0 text-primary" />
                )}
                <span className="truncate font-medium text-foreground">{task.label}</span>
                {task.detail ? (
                  <span className="truncate text-muted-foreground">· {task.detail}</span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2 font-mono text-2xs text-muted-foreground tabular-nums">
                {task.current !== null && task.total !== null ? (
                  <span>
                    {task.current}/{task.total}
                  </span>
                ) : null}
                {pct !== null ? <span>{Math.round(pct)}%</span> : null}
                {eta && !isDone ? <span>{gt`ETA ${{ eta }}`}</span> : null}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Dismiss progress`}
                  onClick={() => {
                    void dismiss({ environmentId, input: { id: task.id } }).then(() =>
                      query.refresh(),
                    );
                  }}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={
                  isError
                    ? "h-full rounded-full bg-destructive"
                    : isDone
                      ? "h-full rounded-full bg-success"
                      : "h-full rounded-full bg-primary transition-[width] duration-300"
                }
                style={{ width: `${pct !== null ? Math.max(2, Math.min(100, pct)) : 35}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
