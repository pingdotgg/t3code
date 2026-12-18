import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  isStudioProject,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useRouter, useSearch } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderInputIcon,
  GitBranchIcon,
  LayersIcon,
  MessageSquareIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { useState } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { RelativeTime } from "~/components/RelativeTime";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SidebarInset } from "~/components/ui/sidebar";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { readLocalApi } from "~/localApi";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects, useServerConfigs, useVisibleThreadShells } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { LinkedProjectsPicker } from "./LinkedProjectsPicker";

export interface StudiosSearch {
  readonly create?: boolean;
}

export function StudiosHomePage() {
  const gt = useGT();
  const router = useRouter();
  const search = useSearch({ from: "/_chat/studios" });

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const targetEnvironmentId: EnvironmentId | null =
    primaryEnvironmentId ?? connectedEnvironmentIds[0] ?? null;

  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const createStudio = useAtomCommand(projectEnvironment.createStudio, { reportFailure: false });
  const convertToStudio = useAtomCommand(projectEnvironment.convertToStudio, {
    reportFailure: false,
  });
  const updateProject = useAtomCommand(projectEnvironment.update);
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  const activeStudios = projects
    .filter((project) => project.archivedAt == null && isStudioProject(project))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const archivedStudios = projects
    .filter((project) => project.archivedAt != null && isStudioProject(project))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const convertibleProjects = projects
    .filter((project) => {
      if (project.archivedAt != null || isStudioProject(project)) return false;
      const scratchRoot = serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot;
      return !isScratchProject(project, scratchRoot);
    })
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const [composerToggle, setComposerToggle] = useState<boolean | null>(null);
  const [movePickerOpen, setMovePickerOpen] = useState(false);
  const [moveQuery, setMoveQuery] = useState("");
  const [convertingProjectId, setConvertingProjectId] = useState<ProjectId | null>(null);
  const composerOpen = composerToggle ?? (search.create === true || activeStudios.length === 0);

  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [linkedProjectIds, setLinkedProjectIds] = useState<ReadonlyArray<ProjectId>>([]);
  const [creating, setCreating] = useState(false);

  const resolveModelForEnvironment = (environmentId: EnvironmentId) => {
    const providers = providersByEnvironment.get(environmentId) ?? [];
    const serverSettings = serverConfigs.get(environmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
    return resolveProjectDefaultProviderModelSelection(providers, serverSettings, null);
  };

  const defaultModelSelection = targetEnvironmentId
    ? resolveModelForEnvironment(targetEnvironmentId)
    : null;

  const toggleProject = (projectId: ProjectId) => {
    setLinkedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    );
  };

  const trimmedName = name.trim();
  const canCreate =
    !creating &&
    trimmedName.length > 0 &&
    targetEnvironmentId !== null &&
    defaultModelSelection !== null;

  const openStudio = (
    environmentId: EnvironmentId,
    mainThreadId: ThreadId,
    tab?: "studio-threads" | "studio-context",
  ) => {
    const ref = scopeThreadRef(environmentId, mainThreadId);
    useRightPanelStore.getState().openStudioWorkspace(ref, tab);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const handleCreate = async () => {
    if (!canCreate || targetEnvironmentId === null || defaultModelSelection === null) return;
    setCreating(true);
    const trimmedInstructions = instructions.trim();
    const result = await createStudio({
      environmentId: targetEnvironmentId,
      input: {
        name: trimmedName,
        modelSelection: defaultModelSelection,
        ...(trimmedInstructions.length > 0 ? { instructions: trimmedInstructions } : {}),
        ...(linkedProjectIds.length > 0 ? { linkedProjectIds } : {}),
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create Studio`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }

    setName("");
    setInstructions("");
    setLinkedProjectIds([]);
    setComposerToggle(false);
    openStudio(targetEnvironmentId, result.value.mainThreadId, "studio-threads");
  };

  const handleConvertProject = async (environmentId: EnvironmentId, projectId: ProjectId) => {
    const modelSelection = resolveModelForEnvironment(environmentId);
    if (!modelSelection) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Enable a provider in Settings first`,
        }),
      );
      return;
    }
    setConvertingProjectId(projectId);
    const result = await convertToStudio({
      environmentId,
      input: {
        projectId,
        modelSelection,
      },
    });
    setConvertingProjectId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not convert project to Studio`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setMovePickerOpen(false);
    setMoveQuery("");
    openStudio(environmentId, result.value.mainThreadId, "studio-threads");
  };

  const setStudioArchived = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    archived: boolean,
  ) => {
    void updateProject({
      environmentId,
      input: {
        projectId,
        archived,
      },
    });
  };

  const convertBackToProject = (environmentId: EnvironmentId, projectId: ProjectId) => {
    void updateProject({
      environmentId,
      input: {
        projectId,
        studioMainThreadId: null,
      },
    });
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Converted back to a regular project`,
        description: gt`All threads and files were kept.`,
      }),
    );
  };

  const handleDeleteStudio = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    title: string,
  ) => {
    const studioThreadCount = threads.filter(
      (thread) => thread.environmentId === environmentId && thread.projectId === projectId,
    ).length;
    const confirmText = [
      gt`Delete Studio "${{ title }}"?`,
      studioThreadCount > 0
        ? gt`This removes the Studio and its ${{ count: studioThreadCount }} threads from Cue. Files on disk are kept.`
        : gt`This removes the Studio from Cue. Files on disk are kept.`,
    ].join("\n");
    const api = readLocalApi();
    const confirmed = api
      ? await settlePromise(() => api.dialogs.confirm(confirmText, { variant: "destructive" }))
      : { _tag: "Success" as const, value: window.confirm(confirmText) };
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    const result = await deleteProject({
      environmentId,
      input: { projectId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete Studio`,
          description: plainErrorSentence(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const visibleStudios = normalizedQuery
    ? activeStudios.filter((studio) => studio.title.toLowerCase().includes(normalizedQuery))
    : activeStudios;

  const normalizedMoveQuery = moveQuery.trim().toLowerCase();
  const visibleConvertible = normalizedMoveQuery
    ? convertibleProjects.filter(
        (project) =>
          project.title.toLowerCase().includes(normalizedMoveQuery) ||
          project.workspaceRoot.toLowerCase().includes(normalizedMoveQuery),
      )
    : convertibleProjects;

  return (
    <SidebarInset
      className="flex h-full min-h-0 flex-col"
      {...workspaceAreaProps("studios", 1, gt`Studios`)}
    >
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <WorkspaceBreadcrumb ariaLabel={gt`Studios`}>
          <WorkspaceBreadcrumbItem>
            <LayersIcon className="size-4 shrink-0 text-muted-foreground" />
            <WorkspaceBreadcrumbText>
              <T>Studios</T>
            </WorkspaceBreadcrumbText>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>

      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer width="wide">
          {/* Header & primary actions */}
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-col gap-1">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                <T>Studios</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>
                  One main chat runs each Studio, splits bigger work into parallel threads, and
                  keeps files, instructions, and schedules together.
                </T>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {activeStudios.length > 3 ? (
                <div className="flex w-52 items-center gap-1.5">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    size="sm"
                    placeholder={gt`Filter Studios…`}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
              ) : null}
              {convertibleProjects.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setMovePickerOpen((value) => !value);
                    if (!movePickerOpen) setComposerToggle(false);
                  }}
                >
                  <FolderInputIcon className="size-4" />
                  <T>Move project</T>
                </Button>
              ) : null}
              {!composerOpen ? (
                <Button
                  type="button"
                  onClick={() => {
                    setMovePickerOpen(false);
                    setComposerToggle(true);
                  }}
                >
                  <PlusIcon className="size-4" />
                  <T>New Studio</T>
                </Button>
              ) : null}
            </div>
          </div>

          {/* Convert existing project to Studio */}
          {movePickerOpen ? (
            <section
              data-testid="studio-convert-project-card"
              className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-5 shadow-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Move a project into Studios</T>
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Adds a main coordinator chat to an existing project. All existing threads,
                      files, and settings come with it.
                    </T>
                  </p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setMovePickerOpen(false)}
                >
                  <T>Close</T>
                </Button>
              </div>

              {convertibleProjects.length > 6 ? (
                <div className="flex items-center gap-1.5">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    size="sm"
                    autoFocus
                    placeholder={gt`Search projects to move…`}
                    value={moveQuery}
                    onChange={(event) => setMoveQuery(event.target.value)}
                  />
                </div>
              ) : null}

              <div className="grid max-h-64 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
                {visibleConvertible.map((project) => {
                  const busy = convertingProjectId === project.id;
                  const threadCount = threads.filter(
                    (thread) =>
                      thread.environmentId === project.environmentId &&
                      thread.projectId === project.id,
                  ).length;
                  return (
                    <button
                      key={`${project.environmentId}:${project.id}`}
                      type="button"
                      disabled={convertingProjectId !== null}
                      onClick={() => void handleConvertProject(project.environmentId, project.id)}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-left transition-colors hover:border-border hover:bg-secondary/50 disabled:opacity-50"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ProjectFavicon project={project} className="size-4 shrink-0" />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium text-foreground">
                            {project.title}
                          </span>
                          <span className="block truncate text-3xs text-muted-foreground">
                            {threadCount > 0 ? (
                              <T>
                                <Var>{threadCount}</Var> existing threads
                              </T>
                            ) : (
                              project.workspaceRoot
                            )}
                          </span>
                        </span>
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground">
                        {busy ? <T>Moving…</T> : <ArrowRightIcon className="size-3.5" />}
                      </span>
                    </button>
                  );
                })}
                {visibleConvertible.length === 0 ? (
                  <p className="col-span-full py-4 text-center text-xs text-muted-foreground">
                    <T>No matching projects.</T>
                  </p>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Clean inline Studio creator */}
          {composerOpen ? (
            <form
              data-testid="studio-create-card"
              className="flex flex-col gap-4 rounded-xl border border-border/80 bg-card p-5 shadow-xs"
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreate();
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">
                  <T>Create a Studio</T>
                </span>
                {activeStudios.length > 0 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setComposerToggle(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                ) : null}
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="studio-home-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="studio-home-name"
                  autoFocus
                  maxLength={200}
                  placeholder={gt`e.g. Frankie v2 Launch, Spring Offsite, Content Pipeline`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="studio-home-instructions">
                  <T>Instructions (optional)</T>
                </Label>
                <Textarea
                  id="studio-home-instructions"
                  rows={2}
                  placeholder={gt`Shared rules, context, or goals for the main chat and every thread it spins up.`}
                  value={instructions}
                  onChange={(event) => setInstructions(event.target.value)}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
                <LinkedProjectsPicker
                  environmentId={targetEnvironmentId}
                  selectedIds={linkedProjectIds}
                  onToggle={toggleProject}
                  size="sm"
                />
                <Button type="submit" disabled={!canCreate}>
                  {creating ? <T>Creating…</T> : <T>Create Studio</T>}
                </Button>
              </div>

              {defaultModelSelection === null && targetEnvironmentId !== null ? (
                <p className="text-xs text-warning">
                  <T>Enable a provider in Settings before creating a Studio.</T>
                </p>
              ) : null}
            </form>
          ) : null}

          {/* Studios grid */}
          {visibleStudios.length > 0 ? (
            <div data-testid="studios-grid" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {visibleStudios.map((studio) => {
                const mainThreadId = studio.studioMainThreadId;
                if (mainThreadId == null) return null;
                const studioThreads = threads.filter(
                  (thread) =>
                    thread.environmentId === studio.environmentId && thread.projectId === studio.id,
                );
                const childCount = studioThreads.filter(
                  (thread) => thread.id !== mainThreadId,
                ).length;
                const activeCount = studioThreads.filter((thread) =>
                  threadRuntimeIsActive(thread.runtime),
                ).length;
                const needsYouCount = studioThreads.filter(
                  (thread) => thread.hasPendingApprovals || thread.hasPendingUserInput,
                ).length;
                const linkedCount = studio.linkedProjectIds?.length ?? 0;

                return (
                  <div
                    key={`${studio.environmentId}:${studio.id}`}
                    className={cn(
                      "group relative flex flex-col justify-between gap-4 rounded-xl border bg-card p-4 transition-colors hover:border-border",
                      needsYouCount > 0 ? "border-warning/50" : "border-border/70",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => openStudio(studio.environmentId, mainThreadId)}
                      className="flex min-w-0 flex-1 cursor-pointer flex-col gap-3 text-left"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-secondary/50">
                            {studio.projectIcon || studio.faviconPath ? (
                              <ProjectFavicon project={studio} className="size-5" />
                            ) : (
                              <LayersIcon className="size-4 text-muted-foreground" />
                            )}
                          </span>
                          <div className="min-w-0">
                            <h2 className="truncate text-sm font-semibold text-foreground">
                              {studio.title}
                            </h2>
                            <p className="text-2xs text-muted-foreground">
                              <RelativeTime timestamp={studio.updatedAt} />
                            </p>
                          </div>
                        </div>

                        {needsYouCount > 0 ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning">
                            <span className="size-1.5 rounded-full bg-warning" />
                            <T>
                              <Var>{needsYouCount}</Var> needs you
                            </T>
                          </span>
                        ) : activeCount > 0 ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-info/15 px-2 py-0.5 text-2xs font-medium text-info">
                            <span className="size-1.5 rounded-full bg-info" />
                            <T>
                              <Var>{activeCount}</Var> active
                            </T>
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <MessageSquareIcon className="size-3.5" />
                          <T>
                            <Var>{childCount}</Var> threads
                          </T>
                        </span>
                        {linkedCount > 0 ? (
                          <span className="inline-flex items-center gap-1">
                            <GitBranchIcon className="size-3.5" />
                            <T>
                              <Var>{linkedCount}</Var> linked projects
                            </T>
                          </span>
                        ) : null}
                      </div>
                    </button>

                    <div className="flex items-center justify-end gap-1 border-t border-border/50 pt-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                openStudio(studio.environmentId, mainThreadId, "studio-context")
                              }
                            />
                          }
                        >
                          <SlidersHorizontalIcon className="size-3.5" />
                          <T>Context</T>
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          <T>Edit name, icon, instructions, files, and linked projects</T>
                        </TooltipPopup>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => convertBackToProject(studio.environmentId, studio.id)}
                            />
                          }
                        >
                          <Undo2Icon className="size-3.5" />
                          <T>To project</T>
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          <T>Convert back to a regular project (keeps all threads)</T>
                        </TooltipPopup>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                setStudioArchived(studio.environmentId, studio.id, true)
                              }
                            />
                          }
                        >
                          <ArchiveIcon className="size-3.5" />
                          <T>Archive</T>
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          <T>Archive Studio</T>
                        </TooltipPopup>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt`Delete ${{ title: studio.title }}`}
                              onClick={() =>
                                void handleDeleteStudio(
                                  studio.environmentId,
                                  studio.id,
                                  studio.title,
                                )
                              }
                            />
                          }
                        >
                          <Trash2Icon className="size-3.5 text-destructive" />
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          <T>Delete Studio</T>
                        </TooltipPopup>
                      </Tooltip>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : activeStudios.length > 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 px-6 py-10 text-center text-sm text-muted-foreground">
              <T>No Studios match your search.</T>
            </div>
          ) : null}

          {/* Archived Studios (reverse state) */}
          {archivedStudios.length > 0 ? (
            <section className="flex flex-col gap-2 pt-2">
              <button
                type="button"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((value) => !value)}
                className="inline-flex cursor-pointer items-center gap-1.5 self-start text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {showArchived ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                <T>
                  Archived (<Var>{archivedStudios.length}</Var>)
                </T>
              </button>
              {showArchived ? (
                <div className="flex flex-col gap-1.5">
                  {archivedStudios.map((studio) => (
                    <div
                      key={`${studio.environmentId}:${studio.id}`}
                      className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-card/60 px-3 py-2"
                    >
                      <span className="truncate text-xs text-muted-foreground">{studio.title}</span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setStudioArchived(studio.environmentId, studio.id, false)}
                        >
                          <ArchiveRestoreIcon className="size-3.5" />
                          <T>Restore</T>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive-outline"
                          onClick={() =>
                            void handleDeleteStudio(studio.environmentId, studio.id, studio.title)
                          }
                        >
                          <Trash2Icon className="size-3.5" />
                          <T>Delete</T>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </WorkspacePageContainer>
      </ScrollArea>
    </SidebarInset>
  );
}
