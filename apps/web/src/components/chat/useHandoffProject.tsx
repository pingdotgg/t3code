import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadHandoffProjectChoice } from "@t3tools/contracts/rpc";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { cloneProjectOverSsh } from "~/lib/addProjectToMachine";
import { useProject, useProjects, useThreadWorkspace } from "~/state/entities";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
) {
  const gt = useGT();
  const m = useMessages();
  const workspace = useThreadWorkspace(threadRef);
  const source = useProject(
    workspace ? { environmentId: threadRef.environmentId, projectId: workspace.projectId } : null,
  );
  const projects = useProjects();
  const cloneTargets = useAddProjectTargets(source, useLogicalProjectEnvironments(source, false));
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();
  const synced = needsProject
    ? projects.filter((project) => project.environmentId === targetId)
    : [];
  const candidates =
    needsProject && projectChoices
      ? [
          ...projectChoices,
          ...synced.filter((project) => !projectChoices.some(({ id }) => id === project.id)),
        ]
      : synced;
  const key = source?.repositoryIdentity
    ? repositoryGroupingKeyOf(source.repositoryIdentity)
    : undefined;
  const matches =
    key && !projectChoices
      ? synced.filter(
          (project) =>
            project.repositoryIdentity &&
            repositoryGroupingKeyOf(project.repositoryIdentity) === key,
        )
      : [];
  const project =
    candidates.find(
      (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
    ) ?? (matches.length === 1 ? matches[0] : undefined);

  const cloneTarget = cloneTargets.find((target) => target.environmentId === targetId);
  // Clones over SSH into that machine's project folder, then hands over the project once set up.
  const clone =
    needsProject && project === undefined && source !== null && cloneTarget !== undefined
      ? (onReady: (projectId: ProjectId) => void) => {
          cloneProjectOverSsh(source, cloneTarget, { waitUntilReady: true }).then(
            onReady,
            (cause: unknown) => {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not start the clone.`,
                  description: thrownErrorMessage(cause, m),
                }),
              );
            },
          );
        }
      : undefined;

  return {
    projectId: project?.id,
    clone,
    picker:
      needsProject && candidates.length > 0 ? (
        <Select
          value={project?.id ?? null}
          disabled={disabled}
          onValueChange={(projectId) => {
            if (projectId && targetId) setPicked({ environmentId: targetId, projectId });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Choose a project`}>
            <SelectValue>{project?.title ?? gt`Choose a project`}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {candidates.map((candidate) => (
              <SelectItem key={candidate.id} value={candidate.id}>
                {candidate.title} · {candidate.workspaceRoot}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null,
  };
}
