import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffProjectChoice,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type RefObject, useRef, useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { useProject, useProjects, useThreadShell } from "~/state/entities";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../ui/select";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  onCloneReady: (projectId: ProjectId) => void,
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
  const pickerRef = useRef<HTMLButtonElement>(null);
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

  const canClone =
    needsProject &&
    matches.length !== 1 &&
    source !== null &&
    targetId !== undefined &&
    cloneTargets.some((target) => target.environmentId === targetId);
  const clone = canClone
    ? (returnFocusTo?: RefObject<HTMLButtonElement | null>) =>
        openAddProjectToMachine({
          projectRef: { projectId: source.id, environmentId: source.environmentId },
          targetEnvironmentId: targetId,
          ...(returnFocusTo ? { returnFocusTo } : {}),
          onReady: (target) => onCloneReady(target.projectId),
        })
    : undefined;
  const cloneInPicker = project === undefined ? undefined : clone;

  return {
    projectId: project?.id,
    cloneFromFooter: project === undefined && clone ? () => clone() : undefined,
    picker:
      needsProject && candidates.length > 0 ? (
        <Select
          value={project ? `project:${project.id}` : null}
          disabled={disabled}
          onValueChange={(value, details) => {
            if (value === "clone" && details.reason === "item-press") {
              cloneInPicker?.(pickerRef);
              return;
            }
            const candidate = candidates.find(({ id }) => value === `project:${id}`);
            if (candidate && targetId) {
              setPicked({ environmentId: targetId, projectId: candidate.id });
            }
          }}
        >
          <SelectTrigger ref={pickerRef} size="sm" aria-label={gt`Choose a project`}>
            <SelectValue>{project?.title ?? gt`Choose a project`}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {candidates.map((candidate) => (
              <SelectItem key={candidate.id} value={`project:${candidate.id}`}>
                {candidate.title} · {candidate.workspaceRoot}
              </SelectItem>
            ))}
            {cloneInPicker ? (
              <>
                <SelectSeparator />
                <SelectItem value="clone">{gt`Add project and move`}</SelectItem>
              </>
            ) : null}
          </SelectPopup>
        </Select>
      ) : null,
  };
}
