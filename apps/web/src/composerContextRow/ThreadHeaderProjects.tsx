import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isStudioProject } from "@t3tools/contracts/orchestrationProject";
import { CheckIcon, LayersIcon } from "lucide-react";
import { memo, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { openCommandPalette } from "../commandPaletteBus";
import { ProjectFavicon } from "../components/ProjectFavicon";
import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../components/ui/combobox";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { NoProjectIcon } from "../sidebarProjects/sidebarProjectIcons";
import {
  useProject,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import {
  resolveLinkedProjects,
  resolveProjectChoiceEffect,
  searchProjectsByTitle,
} from "./contextRowProjects";
import { useRetargetDraftToProject } from "./useRetargetDraftToProject";

const EMPTY_PROJECT_IDS: ReadonlyArray<string> = [];
const MAX_HEADER_ICONS = 3;

/**
 * The chat's projects at the start of the header, where upstream shows its
 * project: one project's icon and name, several projects' icons only, or the
 * no-project square. It opens a searchable list to link and unlink projects
 * (`linkedProjectIds`). An unsent chat without a project moves into the chosen
 * one instead; an unsent chat in a project links more after its first message.
 */
export const ThreadHeaderProjects = memo(function ThreadHeaderProjects(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const serverThread = useQuietThreadShell(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const draftId = useComposerDraftStore((store) => store.getDraftIdByRef(threadRef));
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const threadProject = useProject(projectRef);
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const retargetDraft = useRetargetDraftToProject();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);

  const scratchRoot = scratchWorkspaceRootFor(environmentId);
  const isScratch = threadProject !== null && isScratchProject(threadProject, scratchRoot);
  const ownProject = threadProject && !isScratch ? threadProject : null;
  const linkedProjectIds = serverThread?.linkedProjectIds ?? EMPTY_PROJECT_IDS;
  const linkedProjects = resolveLinkedProjects({
    projects,
    environmentId,
    ownProjectId: threadProject?.id ?? "",
    linkedProjectIds,
  });
  // The chat's own project first, then the others, most recently active first.
  const otherProjects = projects.filter(
    (project) =>
      project.environmentId === environmentId &&
      project.id !== ownProject?.id &&
      !isScratchProject(project, scratchRoot) &&
      !isStudioProject(project),
  );
  const menuProjects = [
    ...(ownProject ? [ownProject] : []),
    ...(open ? sortScopedProjectsForSidebar(otherProjects, threads, "updated_at") : otherProjects),
  ];
  const projectById = new Map(menuProjects.map((project) => [project.id as string, project]));
  const filteredIds = searchProjectsByTitle(menuProjects, query).map(
    (project) => project.id as string,
  );
  const selectedIds = [
    ...(ownProject ? [ownProject.id as string] : []),
    ...linkedProjects.map((project) => project.id as string),
  ];
  const choiceEffect = resolveProjectChoiceEffect({
    isServerThread: serverThread !== null,
    isScratch,
  });

  if (serverThread === null && draftThread === null) return null;

  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const onValueChange = (next: ReadonlyArray<string>) => {
    const nextIds = new Set(next);
    const selected = new Set(selectedIds);
    const added = next.filter((id) => !selected.has(id));
    const removed = selectedIds.filter((id) => !nextIds.has(id) && id !== ownProject?.id);
    if (choiceEffect === "link" && (added.length > 0 || removed.length > 0)) {
      void updateMetadata({
        environmentId,
        input: {
          threadId,
          ...(added.length > 0 ? { linkProjectIds: added as EnvironmentProject["id"][] } : {}),
          ...(removed.length > 0
            ? { unlinkProjectIds: removed as EnvironmentProject["id"][] }
            : {}),
        },
      });
      return;
    }
    const chosen = added[0] === undefined ? undefined : projectById.get(added[0]);
    if (choiceEffect === "retarget" && draftId && chosen) {
      close();
      retargetDraft(draftId, chosen);
    }
  };

  const headerProjects = ownProject ? [ownProject, ...linkedProjects] : linkedProjects;
  const label =
    headerProjects.length === 0
      ? gt`No project`
      : headerProjects.map((project) => project.title).join(", ");
  const hiddenProjectCount = headerProjects.length - MAX_HEADER_ICONS;
  const singleProject = headerProjects.length === 1 ? headerProjects[0] : undefined;

  if (ownProject !== null && isStudioProject(ownProject)) {
    return (
      <>
        <WorkspaceBreadcrumbItem className="shrink">
          <span
            data-studio-header-breadcrumb=""
            className="inline-flex min-w-0 max-w-full items-center gap-2 text-foreground"
          >
            {ownProject.projectIcon || ownProject.faviconPath ? (
              <ProjectFavicon project={ownProject} className="size-4.5 shrink-0" />
            ) : (
              <LayersIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            )}
            <WorkspaceBreadcrumbText className="max-w-56 text-sm font-semibold max-sm:hidden">
              {ownProject.title}
            </WorkspaceBreadcrumbText>
          </span>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator>
          <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
        </WorkspaceBreadcrumbSeparator>
      </>
    );
  }

  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink">
        <Combobox
          multiple
          items={menuProjects.map((project) => project.id as string)}
          filteredItems={filteredIds}
          open={open}
          value={selectedIds as string[]}
          onOpenChange={(nextOpen) => (nextOpen ? setOpen(true) : close())}
          onValueChange={onValueChange}
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <ComboboxTrigger
                  ref={triggerRef}
                  render={
                    <button
                      type="button"
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-sm text-foreground transition-colors hover:text-foreground/80 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                  aria-label={gt`Projects: ${{ projects: label }}`}
                  data-thread-header-projects=""
                />
              }
            >
              {headerProjects.length === 0 ? <NoProjectIcon className="size-5" /> : null}
              {headerProjects.slice(0, MAX_HEADER_ICONS).map((project) => (
                <ProjectFavicon key={project.id} project={project} className="size-5" />
              ))}
              {hiddenProjectCount > 0 ? (
                <span className="text-xs tabular-nums">+{hiddenProjectCount}</span>
              ) : null}
              {/* A single project is named, as upstream's; the name gives way to
                  the thread title on narrow screens. Several show icons only. */}
              {singleProject ? (
                <WorkspaceBreadcrumbText className="max-w-56 text-sm font-semibold max-sm:hidden">
                  {singleProject.title}
                </WorkspaceBreadcrumbText>
              ) : null}
            </TooltipTrigger>
            <TooltipPopup side="bottom">{label}</TooltipPopup>
          </Tooltip>
          <ComboboxPopup align="start" side="bottom" anchor={triggerRef} className="w-72">
            <ComboboxSearchInput
              aria-label={gt`Search projects`}
              placeholder={gt`Search projects`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <ComboboxEmpty>
              {menuProjects.length === 0 ? gt`No projects yet.` : gt`No matching projects.`}
            </ComboboxEmpty>
            <ComboboxList className="max-h-64">
              {filteredIds.map((id) => {
                const project = projectById.get(id);
                if (!project) return null;
                const selected = selectedIds.includes(id);
                return (
                  <ComboboxItem
                    hideIndicator
                    key={id}
                    value={id}
                    disabled={project.id === ownProject?.id || choiceEffect === null}
                  >
                    <ProjectFavicon project={project} className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{project.title}</span>
                    {selected ? <CheckIcon aria-hidden="true" className="size-4 shrink-0" /> : null}
                  </ComboboxItem>
                );
              })}
            </ComboboxList>
            <div className="shrink-0 border-t border-border/60 p-1">
              {choiceEffect === null ? (
                <p className="px-2 py-1 text-muted-foreground text-xs">
                  <T>Link more projects after the first message.</T>
                </p>
              ) : null}
              <button
                type="button"
                className="flex h-7 w-full items-center rounded-sm px-2 text-left text-muted-foreground text-sm hover:bg-accent hover:text-accent-foreground"
                onClick={() => {
                  close();
                  openCommandPalette({ open: "add-project" });
                }}
              >
                <T>New project…</T>
              </button>
            </div>
          </ComboboxPopup>
        </Combobox>
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator>
        <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbSeparator>
    </>
  );
});
