import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffProjectChoice,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, FolderXIcon } from "lucide-react";
import { useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { useProject, useProjects, useThreadShell } from "~/state/entities";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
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

type Candidate = ProjectFaviconProject & {
  readonly id: ProjectId;
  readonly isScratch?: true | undefined;
};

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
  const [query, setQuery] = useState("");
  const filter = useComboboxFilter();
  const synced =
    needsProject && targetId !== undefined
      ? projects.filter(
          (project) => project.environmentId === targetId && project.archivedAt == null,
        )
      : [];
  const listed: ReadonlyArray<Candidate> =
    needsProject && projectChoices && targetId !== undefined
      ? [
          ...projectChoices.map(
            (choice): Candidate =>
              synced.find((project) => project.id === choice.id) ?? {
                ...choice,
                environmentId: targetId,
                faviconPath: null,
                projectIcon: null,
              },
          ),
          ...synced.filter((project) => !projectChoices.some(({ id }) => id === project.id)),
        ]
      : synced;
  // "No project" first: it is where a conversation without a repository usually belongs.
  const candidates = [
    ...listed.filter((candidate) => candidate.isScratch),
    ...listed.filter((candidate) => !candidate.isScratch),
  ];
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
    projectId: project?.id,
    clone,
    picker:
      needsProject && candidates.length > 0 ? (
        <Combobox
          items={candidates}
          filter={(candidate: Candidate, text) =>
            filter.contains(candidate, text, (item) => `${item.title} ${item.workspaceRoot}`)
          }
          autoHighlight
          disabled={disabled}
          value={project ?? null}
          itemToStringLabel={(candidate) => candidate.title}
          isItemEqualToValue={(a, b) => a.id === b.id}
          inputValue={query}
          onInputValueChange={setQuery}
          onOpenChange={(open) => {
            if (!open) setQuery("");
          }}
          onValueChange={(candidate) => {
            if (candidate && targetId)
              setPicked({ environmentId: targetId, projectId: candidate.id });
          }}
        >
          <ComboboxTrigger
            aria-label={gt`Choose a project`}
            render={<Button variant="outline" size="sm" />}
            className="w-full min-w-0 justify-start"
          >
            {project ? <ProjectFavicon project={project} className="size-4 shrink-0" /> : null}
            <span
              className={
                project
                  ? "min-w-0 flex-1 truncate text-start"
                  : "min-w-0 flex-1 truncate text-start text-muted-foreground"
              }
            >
              {project?.title ?? gt`Choose a project`}
            </span>
            <ChevronDownIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground opacity-70"
            />
          </ComboboxTrigger>
          <ComboboxPopup align="start" className="w-(--anchor-width)">
            <ComboboxSearchInput
              aria-label={gt`Search projects`}
              placeholder={gt`Search projects...`}
            />
            <ComboboxEmpty>
              <T>No matching projects.</T>
            </ComboboxEmpty>
            <ComboboxList scrollAreaClassName="max-h-72">
              {(candidate: Candidate) => (
                <ComboboxItem key={candidate.id} value={candidate} selectedFill={false}>
                  <ProjectFavicon project={candidate} className="size-4 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{candidate.title}</span>
                    {candidate.isScratch ? null : (
                      <span className="truncate text-muted-foreground text-xs">
                        {candidate.workspaceRoot}
                      </span>
                    )}
                  </span>
                  {candidate.id === project?.id ? (
                    <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                  ) : null}
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxPopup>
        </Combobox>
      ) : null,
  };
}

/** Says, before the user confirms, that a move outside Git leaves the thread's files behind. */
export function ConversationOnlyNote() {
  return (
    <Alert variant="warning" size="compact" role="note">
      <FolderXIcon />
      <AlertTitle>
        <T>Only the conversation moves</T>
      </AlertTitle>
      <AlertDescription>
        <T>This thread's folder is not a Git repository, so its files stay on this machine.</T>
      </AlertDescription>
    </Alert>
  );
}
