import {
  resolveHandoffProjectSelection,
  type HandoffProjectCandidate,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffProjectChoice,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { MessageSquareDashedIcon } from "lucide-react";
import { useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { deriveProjectIdentity } from "~/projectIdentity";
import { useProject, useProjects, useThreadShell } from "~/state/entities";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectMonogram } from "../ProjectMonogram";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SelectButton } from "../ui/select";

function HandoffProjectIcon({
  candidate,
}: {
  readonly candidate: HandoffProjectCandidate<EnvironmentProject>;
}) {
  if (candidate.isScratch) {
    return <MessageSquareDashedIcon className="size-4 shrink-0" aria-hidden />;
  }
  if (candidate.project !== null) {
    return <ProjectFavicon project={candidate.project} className="size-4 shrink-0" />;
  }
  const identity = deriveProjectIdentity(candidate.title);
  return (
    <ProjectMonogram text={identity.monogram} color={identity.color} className="size-4 shrink-0" />
  );
}

function HandoffProjectLabel({
  candidate,
  label,
}: {
  readonly candidate: HandoffProjectCandidate<EnvironmentProject>;
  readonly label: string;
}) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <HandoffProjectIcon candidate={candidate} />
      <span
        className={
          candidate.showPath
            ? "min-w-0 max-w-[55%] shrink-0 truncate text-sm"
            : "min-w-0 truncate text-sm"
        }
      >
        {label}
      </span>
      {candidate.showPath ? (
        <span className="flex min-w-0 flex-1 font-mono text-muted-foreground text-xs">
          <MiddleTruncate value={candidate.workspaceRoot} />
        </span>
      ) : null}
    </span>
  );
}

function HandoffProjectPicker({
  candidates,
  selected,
  disabled,
  onSelect,
}: {
  readonly candidates: ReadonlyArray<HandoffProjectCandidate<EnvironmentProject>>;
  readonly selected: HandoffProjectCandidate<EnvironmentProject> | undefined;
  readonly disabled: boolean;
  readonly onSelect: (projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const filter = useComboboxFilter();
  const noProjectLabel = gt`No project`;
  const labelFor = (candidate: HandoffProjectCandidate<EnvironmentProject>) =>
    candidate.isScratch ? noProjectLabel : candidate.title;
  const search = query.trim();
  const filteredCandidates =
    search.length === 0
      ? candidates
      : candidates.filter((candidate) => {
          const label = labelFor(candidate);
          return (
            filter.contains(candidate, search, () => label) ||
            (candidate.showPath && filter.contains(candidate, search, (item) => item.workspaceRoot))
          );
        });

  return (
    <Combobox
      items={candidates}
      filteredItems={filteredCandidates}
      autoHighlight
      disabled={disabled}
      itemToStringLabel={labelFor}
      isItemEqualToValue={(left, right) => left.id === right.id}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setQuery("");
      }}
      value={selected ?? null}
      onValueChange={(item) => {
        if (!item) return;
        setOpen(false);
        onSelect(item.id);
      }}
    >
      <ComboboxTrigger aria-label={gt`Choose a project`} render={<SelectButton size="sm" />}>
        {selected ? (
          <HandoffProjectLabel candidate={selected} label={labelFor(selected)} />
        ) : (
          <span className="text-placeholder">{gt`Choose a project`}</span>
        )}
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-(--anchor-width) overflow-hidden">
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <ComboboxList>
          {(item: HandoffProjectCandidate<EnvironmentProject>) => (
            <ComboboxItem key={item.id} hideIndicator value={item}>
              <HandoffProjectLabel candidate={item} label={labelFor(item)} />
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
) {
  const thread = useThreadShell(threadRef);
  const source = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );
  const projects = useProjects();
  const cloneTargets = useAddProjectTargets(source, useLogicalProjectEnvironments(source, false));
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();

  const { candidates, selected } = resolveHandoffProjectSelection({
    targetId,
    needsProject,
    projects,
    source,
    ...(projectChoices === undefined ? {} : { projectChoices }),
    ...(picked === undefined ? {} : { picked }),
  });

  const clone =
    needsProject &&
    selected === undefined &&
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
    projectId: selected?.id,
    clone,
    picker:
      needsProject && candidates.length > 0 && targetId !== undefined ? (
        <HandoffProjectPicker
          key={targetId}
          candidates={candidates}
          selected={selected}
          disabled={disabled}
          onSelect={(projectId) => setPicked({ environmentId: targetId, projectId })}
        />
      ) : null,
  };
}
