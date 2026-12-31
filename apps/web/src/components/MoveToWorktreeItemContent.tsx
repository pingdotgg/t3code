import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { worktreePromotionLeavesBehind } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { FolderGit2Icon } from "lucide-react";

import { useEnvironmentSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { useProject } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { vcsEnvironment } from "../state/vcs";

export function MoveToWorktreeItemContent({
  environmentId,
  projectId,
  isMoving,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  isMoving: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const settings = useEnvironmentSettings(environmentId);
  const status = useEnvironmentQuery(
    project
      ? vcsEnvironment.status({ environmentId, input: { cwd: project.workspaceRoot } })
      : null,
  );
  const leftBehind = worktreePromotionLeavesBehind({ status: status.data, settings, project });

  return (
    <span className={cn("flex min-w-0 gap-1.5", leftBehind ? "items-start" : "items-center")}>
      <FolderGit2Icon className={cn("size-3 shrink-0", leftBehind && "mt-1.5 sm:mt-1")} />
      <span className="flex min-w-0 flex-col">
        <span className="min-w-0 truncate">
          {isMoving ? gt`Moving to worktree…` : gt`Move to new worktree`}
        </span>
        {leftBehind ? (
          <span className="max-w-56 min-w-0 text-pretty text-xs text-muted-foreground">
            {m(leftBehind)}
          </span>
        ) : null}
      </span>
    </span>
  );
}
