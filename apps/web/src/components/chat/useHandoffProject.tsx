import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffProjectChoice,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { useProject, useProjects, useThreadWorkspace } from "~/state/entities";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  selectionRequired: boolean | "linking",
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
) {
  const gt = useGT();
  const workspace = useThreadWorkspace(threadRef);
  const source = useProject(
    workspace ? { environmentId: threadRef.environmentId, projectId: workspace.projectId } : null,
  );
  const projects = useProjects();
  const cloneTargets = useAddProjectTargets(source, useLogicalProjectEnvironments(source, false));
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();
  const needsProject = selectionRequired === "linking" ? !source?.isScratch : selectionRequired;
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
  const key = source?.repositoryIdentity?.canonicalKey;
  const matches =
    key && !projectChoices
      ? synced.filter((project) => project.repositoryIdentity?.canonicalKey === key)
      : [];
  const project =
    candidates.find(
      (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
    ) ?? (matches.length === 1 ? matches[0] : undefined);

  const clone =
    needsProject &&
    project === undefined &&
    source !== null &&
    cloneTargets.some((target) => target.environmentId === targetId) &&
    targetId !== undefined
      ? (onReady: (projectId: ProjectId) => void) =>
          openAddProjectToMachine({
            projectRef: { projectId: source.id, environmentId: source.environmentId },
            targetEnvironmentId: targetId,
            onReady: (target) => onReady(target.projectId),
          })
      : undefined;

  return {
    needsProject,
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
