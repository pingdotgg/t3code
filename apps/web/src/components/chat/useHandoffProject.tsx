import {
  handoffProjectSelection,
  type HandoffRequestSelection,
} from "@t3tools/client-runtime/handoff-request";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffOption,
  ThreadHandoffStartInput,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { useProject, useProjects, useThreadShell } from "~/state/entities";
import { useHandoffAction } from "~/state/threadHandoff";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  chosen: ThreadHandoffOption | undefined,
  disabled: boolean,
  request?: HandoffRequestSelection,
) {
  const gt = useGT();
  const thread = useThreadShell(threadRef);
  const source = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );
  const projects = useProjects();
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();
  const selection = handoffProjectSelection({
    threadRef,
    chosen,
    request,
    projects,
    picked,
    repositoryKey: source?.repositoryIdentity?.canonicalKey,
  });
  const { candidates, project, needsProject, start } = selection;
  const targetId = start?.environmentId;
  const cloneTargets = useAddProjectTargets(source, useLogicalProjectEnvironments(source, false));
  const clone =
    needsProject &&
    project === undefined &&
    source !== null &&
    cloneTargets.some((target) => target.environmentId === targetId) &&
    start !== undefined
      ? (onReady: (input: ThreadHandoffStartInput) => void) =>
          openAddProjectToMachine({
            projectRef: { projectId: source.id, environmentId: source.environmentId },
            targetEnvironmentId: start.environmentId,
            onReady: (target) => onReady({ ...start, projectId: target.projectId }),
          })
      : undefined;

  const { action, permitted, retryPreview } = useHandoffAction(selection, clone !== undefined);
  const showPicker = action.showPicker && candidates.length > 0;
  return {
    action,
    disabled: disabled || !permitted || action.kind === "disabled",
    clone,
    details: action.error ? (
      <>
        <p role="alert" className="text-xs text-destructive wrap-anywhere">
          {action.error}
        </p>
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          disabled={disabled || !permitted}
          onClick={retryPreview}
        >
          {gt`Try again`}
        </Button>
      </>
    ) : action.note ? (
      <p aria-live="polite" className="text-sm text-muted-foreground wrap-anywhere">
        {action.note}
      </p>
    ) : null,
    picker: showPicker ? (
      <Select
        value={project?.id ?? null}
        disabled={disabled || !permitted}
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
