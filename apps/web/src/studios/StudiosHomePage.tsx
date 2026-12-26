import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isStudioProject } from "@t3tools/contracts/orchestrationProject";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { useRouter, useSearch } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderInputIcon,
  LayersIcon,
  MoreHorizontalIcon,
  PaletteIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { RelativeTime } from "~/components/RelativeTime";
import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SidebarInset } from "~/components/ui/sidebar";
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
import { useUiStateStore } from "~/uiStateStore";
import { StudioStatusGlyph } from "./StudioStatusIndicator";
import { isStudioChildThread, resolveStudioSummaryStatus } from "./studioThreads";

const ProjectIconPickerDialog = lazy(() =>
  import("~/components/settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const STUDIO_FILES_DIR = "files";
const MAX_SEED_FILE_BYTES = 1_000_000;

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
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const createStudio = useAtomCommand(projectEnvironment.createStudio, { reportFailure: false });
  const convertToStudio = useAtomCommand(projectEnvironment.convertToStudio, {
    reportFailure: false,
  });
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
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

  const linkableProjects = targetEnvironmentId
    ? convertibleProjects
        .filter((project) => project.environmentId === targetEnvironmentId)
        .toSorted((left, right) => left.title.localeCompare(right.title))
    : [];

  const [composerToggle, setComposerToggle] = useState<boolean | null>(null);
  const [movePickerOpen, setMovePickerOpen] = useState(false);
  const [moveQuery, setMoveQuery] = useState("");
  const [convertingProjectId, setConvertingProjectId] = useState<ProjectId | null>(null);
  const composerOpen = composerToggle ?? (search.create === true || activeStudios.length === 0);

  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [projectIcon, setProjectIcon] = useState<ProjectIconOverride | null>(null);
  const [iconPickerTarget, setIconPickerTarget] = useState<
    | { readonly kind: "new" }
    | {
        readonly kind: "existing";
        readonly environmentId: EnvironmentId;
        readonly id: ProjectId;
        readonly title: string;
        readonly projectIcon: ProjectIconOverride | null;
      }
    | null
  >(null);
  const [linkedProjectIds, setLinkedProjectIds] = useState<ReadonlyArray<ProjectId>>([]);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const [contextProjectQuery, setContextProjectQuery] = useState("");
  const [pendingFiles, setPendingFiles] = useState<ReadonlyArray<File>>([]);
  const [draggingContext, setDraggingContext] = useState(false);
  const [creating, setCreating] = useState(false);
  const seedFileInputRef = useRef<HTMLInputElement>(null);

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

  const queueSeedFiles = (fileList: FileList | ReadonlyArray<File>) => {
    const incoming = Array.from(fileList).filter((file) => {
      if (file.size > MAX_SEED_FILE_BYTES) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`File too large`,
            description: gt`${{ name: file.name }} exceeds the 1 MB text upload limit.`,
          }),
        );
        return false;
      }
      return true;
    });
    if (incoming.length === 0) return;
    setPendingFiles((current) => {
      const seen = new Set(current.map((file) => file.name));
      const added = incoming.filter((file) => !seen.has(file.name));
      return [...current, ...added];
    });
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
        ...(projectIcon ? { projectIcon } : {}),
      },
    });
    if (result._tag === "Failure") {
      setCreating(false);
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

    for (const file of pendingFiles) {
      const safeName = file.name.replace(/[/\\]+/g, "-").trim();
      if (!safeName) continue;
      const contents = await file.text();
      await writeFile({
        environmentId: targetEnvironmentId,
        input: {
          cwd: result.value.workspaceRoot,
          relativePath: `${STUDIO_FILES_DIR}/${safeName}`,
          contents,
        },
      });
    }

    setCreating(false);
    setName("");
    setInstructions("");
    setProjectIcon(null);
    setLinkedProjectIds([]);
    setPendingFiles([]);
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

  const normalizedContextProjectQuery = contextProjectQuery.trim().toLowerCase();
  const visibleLinkableProjects = normalizedContextProjectQuery
    ? linkableProjects.filter(
        (project) =>
          project.title.toLowerCase().includes(normalizedContextProjectQuery) ||
          project.workspaceRoot.toLowerCase().includes(normalizedContextProjectQuery),
      )
    : linkableProjects;

  const selectedProjects = linkedProjectIds
    .map((id) => linkableProjects.find((project) => project.id === id))
    .filter((project): project is NonNullable<typeof project> => project !== undefined);

  const previewStudioProject = {
    environmentId: targetEnvironmentId ?? ("local" as EnvironmentId),
    workspaceRoot: ".",
    title: trimmedName || gt`Studio`,
    faviconPath: null,
    projectIcon,
  };

  return (
    <SidebarInset
      className="flex h-full min-h-0 flex-col"
      {...workspaceAreaProps("studios", 1, gt`Studios`)}
    >
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/50">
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
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 py-4">
            {/* Calm header & primary actions */}
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="flex flex-col gap-1">
                <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                  <T>Studios</T>
                </h1>
                <p className="text-sm text-muted-foreground">
                  <T>
                    One main chat runs each Studio, splits bigger work into parallel threads, and
                    keeps context in one place.
                  </T>
                </p>
              </div>
              <div className="flex items-center gap-2">
                {convertibleProjects.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setMovePickerOpen((value) => !value);
                      if (!movePickerOpen) setComposerToggle(false);
                    }}
                  >
                    <FolderInputIcon className="size-3.5" />
                    <T>Move project</T>
                  </Button>
                ) : null}
                {!composerOpen ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      setMovePickerOpen(false);
                      setComposerToggle(true);
                    }}
                  >
                    <PlusIcon className="size-3.5" />
                    <T>New Studio</T>
                  </Button>
                ) : null}
              </div>
            </div>

            {/* Convert existing project to Studio */}
            {movePickerOpen ? (
              <section
                data-testid="studio-convert-project-card"
                className="flex flex-col gap-4 rounded-2xl border border-border/70 bg-card p-6 shadow-xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold tracking-tight text-foreground">
                      <T>Move a project into Studios</T>
                    </h2>
                    <p className="mt-0.5 text-sm text-muted-foreground">
                      <T>
                        Your chats, files, and settings come with it, plus a main coordinator chat
                        to run parallel work.
                      </T>
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={gt`Close`}
                    onClick={() => setMovePickerOpen(false)}
                    className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <XIcon className="size-4" />
                  </button>
                </div>

                {convertibleProjects.length > 5 ? (
                  <div className="flex items-center gap-2 rounded-xl bg-muted/50 px-3 py-2">
                    <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <input
                      type="text"
                      autoFocus
                      placeholder={gt`Search projects…`}
                      value={moveQuery}
                      onChange={(event) => setMoveQuery(event.target.value)}
                      className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                    />
                  </div>
                ) : null}

                <div className="grid max-h-64 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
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
                        className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-muted/60 disabled:opacity-50"
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <ProjectFavicon project={project} className="size-4 shrink-0" />
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {project.title}
                            </span>
                            {threadCount > 0 ? (
                              <span className="block text-xs text-muted-foreground">
                                <T>
                                  <Var>{threadCount}</Var> existing threads
                                </T>
                              </span>
                            ) : null}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {busy ? <T>Moving…</T> : <ArrowRightIcon className="size-3.5" />}
                        </span>
                      </button>
                    );
                  })}
                  {visibleConvertible.length === 0 ? (
                    <p className="col-span-full py-6 text-center text-sm text-muted-foreground">
                      <T>No matching projects.</T>
                    </p>
                  ) : null}
                </div>
              </section>
            ) : null}

            {/* Clean Claude-inspired Studio creator */}
            {composerOpen ? (
              <form
                data-testid="studio-create-card"
                className="mx-auto flex w-full max-w-xl flex-col gap-5 rounded-2xl border border-border/70 bg-card p-6 shadow-xs"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleCreate();
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold tracking-tight text-foreground">
                    <T>New Studio</T>
                  </h2>
                  {activeStudios.length > 0 ? (
                    <button
                      type="button"
                      aria-label={gt`Close`}
                      onClick={() => setComposerToggle(false)}
                      className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <XIcon className="size-4" />
                    </button>
                  ) : null}
                </div>

                {/* Name with embedded icon picker button */}
                <div className="flex flex-col gap-2">
                  <label htmlFor="studio-home-name" className="text-sm font-medium text-foreground">
                    <T>Name</T>
                  </label>
                  <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-2.5 py-2 transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 focus-within:ring-inset">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={gt`Choose Studio icon`}
                            onClick={() => setIconPickerTarget({ kind: "new" })}
                            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-muted/70 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          />
                        }
                      >
                        {projectIcon ? (
                          <ProjectFavicon project={previewStudioProject} className="size-4" />
                        ) : (
                          <LayersIcon className="size-4" />
                        )}
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        <T>Choose icon</T>
                      </TooltipPopup>
                    </Tooltip>
                    <input
                      id="studio-home-name"
                      type="text"
                      autoFocus
                      maxLength={200}
                      placeholder={gt`API performance`}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/70"
                    />
                  </div>
                </div>

                {/* Soft-filled instructions textarea */}
                <div className="flex flex-col gap-2">
                  <label
                    htmlFor="studio-home-instructions"
                    className="flex items-baseline gap-1.5 text-sm font-medium text-foreground"
                  >
                    <T>What do you want to work on?</T>
                    <span className="text-xs font-normal text-muted-foreground">
                      <T>(optional)</T>
                    </span>
                  </label>
                  <textarea
                    id="studio-home-instructions"
                    rows={3}
                    placeholder={gt`Finalize the Q3 launch plan`}
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                    className="w-full resize-y rounded-xl border border-transparent bg-muted/45 px-3.5 py-2.5 text-sm text-foreground transition-colors outline-none placeholder:text-muted-foreground/70 focus:border-border focus:bg-background"
                  />
                </div>

                {/* Unified Context card with + popover & drag-drop */}
                <div
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDraggingContext(true);
                  }}
                  onDragLeave={() => setDraggingContext(false)}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDraggingContext(false);
                    if (event.dataTransfer.files.length > 0) {
                      queueSeedFiles(event.dataTransfer.files);
                    }
                  }}
                  className={cn(
                    "flex flex-col gap-3 rounded-xl border p-4 transition-colors",
                    draggingContext
                      ? "border-primary bg-muted/40"
                      : "border-border/70 bg-background/60",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-baseline gap-1.5 text-sm font-medium text-foreground">
                      <T>Context</T>
                      <span className="text-xs font-normal text-muted-foreground">
                        <T>(optional)</T>
                      </span>
                    </span>

                    <Popover
                      open={contextPopoverOpen}
                      onOpenChange={(nextOpen) => {
                        setContextPopoverOpen(nextOpen);
                        if (!nextOpen) setContextProjectQuery("");
                      }}
                    >
                      <PopoverTrigger
                        render={
                          <button
                            type="button"
                            aria-label={gt`Add context`}
                            className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          />
                        }
                      >
                        <PlusIcon className="size-4" />
                      </PopoverTrigger>
                      <PopoverPopup align="end" width="sm" padding="compact">
                        <div className="flex flex-col gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setContextPopoverOpen(false);
                              seedFileInputRef.current?.click();
                            }}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted"
                          >
                            <UploadIcon className="size-3.5 text-muted-foreground" />
                            <T>Upload text or markdown files</T>
                          </button>
                          {linkableProjects.length > 0 ? (
                            <>
                              <div className="border-t border-border/60 pt-2">
                                <div className="flex items-center gap-1.5 rounded-lg bg-muted/50 px-2 py-1.5">
                                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                                  <input
                                    type="text"
                                    placeholder={gt`Link coding projects…`}
                                    value={contextProjectQuery}
                                    onChange={(event) => setContextProjectQuery(event.target.value)}
                                    className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                                  />
                                </div>
                              </div>
                              <ScrollArea className="max-h-48">
                                <div className="flex flex-col gap-0.5 pe-1">
                                  {visibleLinkableProjects.map((project) => {
                                    const linked = linkedProjectIds.includes(project.id);
                                    return (
                                      <button
                                        key={project.id}
                                        type="button"
                                        onClick={() => toggleProject(project.id)}
                                        className={cn(
                                          "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted",
                                          linked
                                            ? "font-medium text-foreground"
                                            : "text-muted-foreground",
                                        )}
                                      >
                                        <ProjectFavicon
                                          project={project}
                                          className="size-3.5 shrink-0"
                                        />
                                        <span className="min-w-0 flex-1 truncate">
                                          {project.title}
                                        </span>
                                        {linked ? (
                                          <CheckIcon className="size-3.5 shrink-0 text-primary" />
                                        ) : null}
                                      </button>
                                    );
                                  })}
                                </div>
                              </ScrollArea>
                            </>
                          ) : null}
                        </div>
                      </PopoverPopup>
                    </Popover>
                  </div>

                  {selectedProjects.length > 0 || pendingFiles.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {selectedProjects.map((project) => (
                        <span
                          key={project.id}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-muted/70 px-2.5 py-1 text-xs text-foreground"
                        >
                          <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                          <span className="max-w-40 truncate">{project.title}</span>
                          <button
                            type="button"
                            aria-label={gt`Remove ${{ title: project.title }}`}
                            onClick={() => toggleProject(project.id)}
                            className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                          >
                            <XIcon className="size-3" />
                          </button>
                        </span>
                      ))}
                      {pendingFiles.map((file) => (
                        <span
                          key={file.name}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-muted/70 px-2.5 py-1 text-xs text-foreground"
                        >
                          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="max-w-40 truncate">{file.name}</span>
                          <button
                            type="button"
                            aria-label={gt`Remove ${{ name: file.name }}`}
                            onClick={() =>
                              setPendingFiles((current) =>
                                current.filter((item) => item.name !== file.name),
                              )
                            }
                            className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                          >
                            <XIcon className="size-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => setContextPopoverOpen(true)}
                    className="w-full cursor-pointer rounded-xl border border-dashed border-border/80 px-4 py-4 text-center text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
                  >
                    <T>Drop in files, or add coding projects manually</T>
                  </button>

                  <input
                    ref={seedFileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    accept=".md,.mdx,.txt,.json,.csv,.tsv,.yaml,.yml,.toml,.xml,.html,.css,.js,.ts,.tsx,.py,.sql,.sh"
                    onChange={(event) => {
                      const files = event.target.files;
                      if (files && files.length > 0) {
                        queueSeedFiles(files);
                      }
                      event.target.value = "";
                    }}
                  />
                </div>

                {defaultModelSelection === null && targetEnvironmentId !== null ? (
                  <p className="text-xs text-warning">
                    <T>Enable a provider in Settings before creating a Studio.</T>
                  </p>
                ) : null}

                <div className="flex items-center justify-end gap-2 pt-1">
                  {activeStudios.length > 0 ? (
                    <Button type="button" variant="ghost" onClick={() => setComposerToggle(false)}>
                      <T>Cancel</T>
                    </Button>
                  ) : null}
                  <Button type="submit" disabled={!canCreate}>
                    {creating ? <T>Creating…</T> : <T>Create Studio</T>}
                  </Button>
                </div>
              </form>
            ) : null}

            {/* Quiet filter bar when many Studios exist */}
            {activeStudios.length > 4 ? (
              <div className="flex items-center gap-2 rounded-xl bg-muted/50 px-3 py-2">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  placeholder={gt`Search Studios…`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                />
                {query ? (
                  <button
                    type="button"
                    aria-label={gt`Clear search`}
                    onClick={() => setQuery("")}
                    className="cursor-pointer text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Studios gallery */}
            {visibleStudios.length > 0 ? (
              <div data-testid="studios-grid" className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {visibleStudios.map((studio) => {
                  const mainThreadId = studio.studioMainThreadId;
                  if (mainThreadId == null) return null;
                  const resolveVisitedAt = (thread: EnvironmentThreadShell) =>
                    resolveThreadLastVisitedAt(
                      thread.lastVisitedAt,
                      localLastVisitedAtById[
                        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
                      ],
                    );
                  const mainThread = threads.find(
                    (thread) =>
                      thread.environmentId === studio.environmentId && thread.id === mainThreadId,
                  );
                  const childThreads = threads.filter((thread) =>
                    isStudioChildThread(thread, {
                      environmentId: studio.environmentId,
                      projectId: studio.id,
                      mainThreadId,
                    }),
                  );
                  const allStudioThreads = mainThread
                    ? [mainThread, ...childThreads]
                    : childThreads;
                  const childCount = childThreads.length;
                  const summary = resolveStudioSummaryStatus(allStudioThreads, resolveVisitedAt);
                  const linkedCount =
                    (studio.linkedProjectIds?.length ?? 0) + (studio.trackedFolders?.length ?? 0);

                  return (
                    <div
                      key={`${studio.environmentId}:${studio.id}`}
                      className={cn(
                        "group relative flex flex-col justify-between gap-5 rounded-2xl border bg-card/90 p-5 transition-colors hover:border-border",
                        summary.needsYouCount > 0
                          ? "border-warning/45"
                          : summary.failedCount > 0
                            ? "border-error/45"
                            : summary.completedCount > 0 && summary.activeCount === 0
                              ? "border-success/45"
                              : "border-border/60",
                      )}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => openStudio(studio.environmentId, mainThreadId)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                        >
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/70">
                            {studio.projectIcon || studio.faviconPath ? (
                              <ProjectFavicon project={studio} className="size-5" />
                            ) : (
                              <LayersIcon className="size-4 text-muted-foreground" />
                            )}
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-semibold text-foreground">
                              {studio.title}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              <RelativeTime timestamp={studio.updatedAt} />
                            </span>
                          </span>
                        </button>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {summary.needsYouCount > 0 ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning">
                              <StudioStatusGlyph kind={summary.topStatus?.kind ?? "approval"} />
                              <T>
                                <Var>{summary.needsYouCount}</Var> needs you
                              </T>
                            </span>
                          ) : summary.activeCount > 0 ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-info/15 px-2 py-0.5 text-2xs font-medium text-info">
                              <StudioStatusGlyph kind={summary.topStatus?.kind ?? "working"} />
                              <T>
                                <Var>{summary.activeCount}</Var> live
                              </T>
                            </span>
                          ) : summary.failedCount > 0 ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-error/15 px-2 py-0.5 text-2xs font-medium text-error">
                              <StudioStatusGlyph kind={summary.topStatus?.kind ?? "failed"} />
                              <T>
                                <Var>{summary.failedCount}</Var> failed
                              </T>
                            </span>
                          ) : summary.completedCount > 0 ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-success/15 px-2 py-0.5 text-2xs font-medium text-success">
                              <StudioStatusGlyph kind="done" />
                              <T>
                                <Var>{summary.completedCount}</Var> ready
                              </T>
                            </span>
                          ) : null}

                          <Menu>
                            <MenuTrigger
                              render={
                                <button
                                  type="button"
                                  aria-label={gt`Studio actions for ${{ title: studio.title }}`}
                                  className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100"
                                />
                              }
                            >
                              <MoreHorizontalIcon className="size-4" />
                            </MenuTrigger>
                            <MenuPopup align="end">
                              <MenuItem
                                onClick={() =>
                                  openStudio(studio.environmentId, mainThreadId, "studio-context")
                                }
                              >
                                <SlidersHorizontalIcon className="size-4" />
                                <T>Context &amp; settings</T>
                              </MenuItem>
                              <MenuItem
                                onClick={() =>
                                  setIconPickerTarget({
                                    kind: "existing",
                                    environmentId: studio.environmentId,
                                    id: studio.id,
                                    title: studio.title,
                                    projectIcon: studio.projectIcon ?? null,
                                  })
                                }
                              >
                                <PaletteIcon className="size-4" />
                                <T>Change icon</T>
                              </MenuItem>
                              <MenuItem
                                onClick={() =>
                                  convertBackToProject(studio.environmentId, studio.id)
                                }
                              >
                                <Undo2Icon className="size-4" />
                                <T>Convert to project</T>
                              </MenuItem>
                              <MenuItem
                                onClick={() =>
                                  setStudioArchived(studio.environmentId, studio.id, true)
                                }
                              >
                                <ArchiveIcon className="size-4" />
                                <T>Archive Studio</T>
                              </MenuItem>
                              <MenuSeparator />
                              <MenuItem
                                variant="destructive"
                                onClick={() =>
                                  void handleDeleteStudio(
                                    studio.environmentId,
                                    studio.id,
                                    studio.title,
                                  )
                                }
                              >
                                <Trash2Icon className="size-4" />
                                <T>Delete Studio</T>
                              </MenuItem>
                            </MenuPopup>
                          </Menu>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => openStudio(studio.environmentId, mainThreadId)}
                        className="flex cursor-pointer items-center gap-2 text-left text-xs text-muted-foreground"
                      >
                        <span>
                          <T>
                            <Var>{childCount}</Var> threads
                          </T>
                        </span>
                        {linkedCount > 0 ? (
                          <>
                            <span aria-hidden>·</span>
                            <span>
                              <T>
                                <Var>{linkedCount}</Var> linked
                              </T>
                            </span>
                          </>
                        ) : null}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : activeStudios.length > 0 ? (
              <div className="rounded-2xl border border-dashed border-border/70 px-6 py-10 text-center text-sm text-muted-foreground">
                <T>No Studios match your search.</T>
              </div>
            ) : null}

            {/* Archived Studios */}
            {archivedStudios.length > 0 ? (
              <section className="flex flex-col gap-2">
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
                    Archived · <Var>{archivedStudios.length}</Var>
                  </T>
                </button>
                {showArchived ? (
                  <div className="flex flex-col gap-1">
                    {archivedStudios.map((studio) => (
                      <div
                        key={`${studio.environmentId}:${studio.id}`}
                        className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 transition-colors hover:bg-muted/50"
                      >
                        <span className="truncate text-sm text-muted-foreground">
                          {studio.title}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              setStudioArchived(studio.environmentId, studio.id, false)
                            }
                          >
                            <ArchiveRestoreIcon className="size-3.5" />
                            <T>Restore</T>
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              void handleDeleteStudio(studio.environmentId, studio.id, studio.title)
                            }
                          >
                            <Trash2Icon className="size-3.5 text-destructive" />
                            <T>Delete</T>
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}
          </div>
        </WorkspacePageContainer>
      </ScrollArea>

      {iconPickerTarget ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={iconPickerTarget.kind === "new" ? projectIcon : iconPickerTarget.projectIcon}
            projectName={
              iconPickerTarget.kind === "new"
                ? trimmedName || gt`New Studio`
                : iconPickerTarget.title
            }
            title={gt`Choose Studio icon`}
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setIconPickerTarget(null);
            }}
            onSelect={(icon) => {
              if (iconPickerTarget.kind === "new") {
                setProjectIcon(icon);
                return;
              }
              void updateProject({
                environmentId: iconPickerTarget.environmentId,
                input: {
                  projectId: iconPickerTarget.id,
                  faviconPath: null,
                  projectIcon: icon,
                },
              });
            }}
          />
        </Suspense>
      ) : null}
    </SidebarInset>
  );
}
