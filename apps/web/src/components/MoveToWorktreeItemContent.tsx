import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { worktreePromotionLeavesBehind } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { FolderGit2Icon } from "lucide-react";

import { useEnvironmentSettings } from "../hooks/useSettings";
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
    <span className="flex min-w-0 items-start gap-1.5">
      <FolderGit2Icon className="mt-1 size-3 shrink-0" />
      <span className="flex min-w-0 max-w-56 flex-col">
        <span className="min-w-0 truncate">
          {isMoving ? gt`Moving to worktree…` : gt`Move to new worktree`}
        </span>
        {leftBehind ? (
          <span className="min-w-0 text-pretty text-xs text-muted-foreground">{m(leftBehind)}</span>
        ) : null}
      </span>
    </span>
  );
}
