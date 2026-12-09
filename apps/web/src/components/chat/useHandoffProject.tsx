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
import { useProject, useProjects, useThreadShell } from "~/state/entities";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const CLONE_VALUE = "clone";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
) {
  const gt = useGT();
  const thread = useThreadShell(threadRef);
  const source = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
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
  const key = source?.repositoryIdentity?.canonicalKey;
  const matches =
    key && !projectChoices
      ? synced.filter((project) => project.repositoryIdentity?.canonicalKey === key)
      : [];
  const matched = matches.length === 1 ? matches[0] : undefined;
  const project =
    candidates.find(
      (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
    ) ?? matched;
  const canClone =
    needsProject &&
    source !== null &&
    cloneTargets.some((target) => target.environmentId === targetId) &&
    targetId !== undefined;
  // Clearing a pick only brings back cloning when no project matched the repository on its own.
  const canReturnToClone = canClone && project !== undefined && matched === undefined;

  const clone =
    canClone && project === undefined
      ? (onReady: (projectId: ProjectId) => void) =>
          openAddProjectToMachine({
            projectRef: { projectId: source.id, environmentId: source.environmentId },
            targetEnvironmentId: targetId,
            onReady: (target) => onReady(target.projectId),
          })
      : undefined;

  return {
    projectId: project?.id,
    clone,
    picker:
      needsProject && candidates.length > 0 ? (
        <Select
          value={project?.id ?? null}
          disabled={disabled}
          onValueChange={(value) => {
            if (value === CLONE_VALUE) setPicked(undefined);
            else if (value && targetId) setPicked({ environmentId: targetId, projectId: value });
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
            {canReturnToClone ? (
              <SelectItem value={CLONE_VALUE}>{gt`Add project and move`}</SelectItem>
            ) : null}
          </SelectPopup>
        </Select>
      ) : null,
  };
}
