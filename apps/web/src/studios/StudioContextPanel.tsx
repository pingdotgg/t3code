import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isStudioProject } from "@t3tools/contracts/orchestrationProject";
import type { ProjectIconOverride, ProjectReadFileResult } from "@t3tools/contracts/project";
import type { ScheduledTask, ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { useRouter } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BrainIcon,
  CalendarClockIcon,
  CheckIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LayersIcon,
  MoreHorizontalIcon,
  PaletteIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  SearchIcon,
  Trash2Icon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  useProject,
  useProjects,
  useServerConfigs,
  useVisibleThreadShells,
} from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

const ProjectIconPickerDialog = lazy(() =>
  import("~/components/settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const STUDIO_INSTRUCTIONS_PATH = "INSTRUCTIONS.md";
const STUDIO_FILES_DIR = "files";
const STUDIO_MEMORY_DIR = "memory";
const MAX_UPLOAD_BYTES = 1_000_000;

type InlineScheduleCadence = "daily" | "weekdays" | "weekly" | "hourly";

function buildInlineSchedule(
  cadence: InlineScheduleCadence,
  timeOfDay: string,
): ScheduledTaskUpsertSchedule {
  const safeTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay) ? timeOfDay : "09:00";
  switch (cadence) {
    case "hourly":
      return { type: "interval", everyMs: 60 * 60 * 1000 };
    case "weekdays":
      return { type: "fixed_time", timeOfDay: safeTime, weekdays: [1, 2, 3, 4, 5] };
    case "weekly":
      return { type: "fixed_time", timeOfDay: safeTime, weekdays: [1] };
    case "daily":
      return { type: "fixed_time", timeOfDay: safeTime };
  }
}

function sanitizeNoteFileName(raw: string): string {
  const trimmed = raw.trim().replace(/[/\\]+/g, "-");
  if (trimmed.length === 0) return "";
  return /\.[a-z0-9]{1,8}$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
}

function folderLeafName(folderPath: string): string {
  const normalized = folderPath.replace(/[/\\]+$/, "");
  const parts = normalized.split(/[/\\]/);
  return parts[parts.length - 1] || folderPath;
}

export function StudioContextPanel({
  threadRef,
  environmentId,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const router = useRouter();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const studio = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const allThreads = useVisibleThreadShells();

  const workspaceRoot = studio?.workspaceRoot ?? ".";
  const scratchRoot = serverConfigs.get(environmentId)?.scratchWorkspaceRoot;

  const instructionsAtom = projectEnvironment.readFile({
    environmentId,
    input: { cwd: workspaceRoot, relativePath: STUDIO_INSTRUCTIONS_PATH, allowMissing: true },
  });
  const instructionsResult = useAtomValue(instructionsAtom);

  const filesDirAtom = projectEnvironment.listEntries({
    environmentId,
    input: { cwd: workspaceRoot, directoryPath: STUDIO_FILES_DIR },
  });
  const filesResult = useAtomValue(filesDirAtom);

  const memoryDirAtom = projectEnvironment.listEntries({
    environmentId,
    input: { cwd: workspaceRoot, directoryPath: STUDIO_MEMORY_DIR },
  });
  const memoryResult = useAtomValue(memoryDirAtom);

  const rootEntriesAtom = projectEnvironment.listEntries({
    environmentId,
    input: { cwd: workspaceRoot, directoryPath: "" },
  });
  const rootEntriesResult = useAtomValue(rootEntriesAtom);

  const scheduledTasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );

  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update);
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const upsertScheduledTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    reportFailure: false,
  });
  const setScheduledTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled);
  const runScheduledTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    reportFailure: false,
  });

  const loadedInstructions = AsyncResult.isSuccess(instructionsResult)
    ? instructionsResult.value
    : null;
  const [draftInstructions, setDraftInstructions] = useState<{
    text: string;
    base: ProjectReadFileResult;
  } | null>(null);
  const [savingInstructions, setSavingInstructions] = useState(false);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [iconPickerOpen, setIconPickerOpen] = useState(false);

  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkQuery, setLinkQuery] = useState("");
  const [addingNote, setAddingNote] = useState(false);
  const [newNoteName, setNewNoteName] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileUploadInputRef = useRef<HTMLInputElement>(null);

  const [addingFolder, setAddingFolder] = useState(false);
  const [folderPathDraft, setFolderPathDraft] = useState("");
  const [deletingStudio, setDeletingStudio] = useState(false);

  const [addingMemory, setAddingMemory] = useState(false);
  const [newMemoryName, setNewMemoryName] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);

  const [addingSchedule, setAddingSchedule] = useState(false);
  const [scheduleTitle, setScheduleTitle] = useState("");
  const [schedulePrompt, setSchedulePrompt] = useState("");
  const [scheduleCadence, setScheduleCadence] = useState<InlineScheduleCadence>("daily");
  const [scheduleTime, setScheduleTime] = useState("09:00");
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);

  const instructionsValue = draftInstructions?.text ?? loadedInstructions?.contents ?? "";
  const instructionsDirty = draftInstructions !== null;

  const refreshStudioFiles = () => {
    appAtomRegistry.refresh(filesDirAtom);
    appAtomRegistry.refresh(memoryDirAtom);
    appAtomRegistry.refresh(rootEntriesAtom);
  };

  const saveInstructions = async () => {
    if (!studio || savingInstructions || !draftInstructions) return;
    const { base } = draftInstructions;
    setSavingInstructions(true);
    const result = await writeFile({
      environmentId,
      input: {
        cwd: studio.workspaceRoot,
        relativePath: STUDIO_INSTRUCTIONS_PATH,
        ifRevisions: [fileContentRevision(base.contents, base.exists)],
        contents:
          instructionsValue.endsWith("\n") || instructionsValue.length === 0
            ? instructionsValue
            : `${instructionsValue}\n`,
      },
    });
    setSavingInstructions(false);
    appAtomRegistry.refresh(instructionsAtom);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save instructions`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setDraftInstructions(null);
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Studio instructions saved`,
      }),
    );
  };

  const saveTitle = async () => {
    if (!studio) return;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed.length === 0 || trimmed === studio.title) return;
    await updateProject({
      environmentId,
      input: {
        projectId: studio.id,
        title: trimmed,
      },
    });
  };

  const handleSelectIcon = (icon: ProjectIconOverride) => {
    if (!studio) return;
    void updateProject({
      environmentId,
      input: {
        projectId: studio.id,
        faviconPath: null,
        projectIcon: icon,
      },
    });
  };

  const linkedIds = studio?.linkedProjectIds ?? [];
  const linkableProjects = allProjects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        project.archivedAt == null &&
        !isStudioProject(project) &&
        !isScratchProject(project, scratchRoot),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));

  const linkedProjects = linkedIds
    .map((id) => linkableProjects.find((project) => project.id === id))
    .filter((project): project is NonNullable<typeof project> => project !== undefined);

  const normalizedLinkQuery = linkQuery.trim().toLowerCase();
  const filteredLinkable = normalizedLinkQuery
    ? linkableProjects.filter(
        (project) =>
          project.title.toLowerCase().includes(normalizedLinkQuery) ||
          project.workspaceRoot.toLowerCase().includes(normalizedLinkQuery),
      )
    : linkableProjects;

  const toggleLinkedProject = (targetId: ProjectId) => {
    if (!studio) return;
    const next = linkedIds.includes(targetId)
      ? linkedIds.filter((id) => id !== targetId)
      : [...linkedIds, targetId];
    void updateProject({
      environmentId,
      input: {
        projectId: studio.id,
        linkedProjectIds: next,
      },
    });
  };

  const addLocalFolder = async (rawPath: string) => {
    if (!studio) return;
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return;
    await updateProject({
      environmentId,
      input: {
        projectId: studio.id,
        trackFolders: [{ path: trimmed, name: folderLeafName(trimmed) }],
      },
    });
    setFolderPathDraft("");
    setAddingFolder(false);
  };

  const pickLocalFolder = async () => {
    const api = readLocalApi();
    if (!api) {
      setAddingFolder(true);
      return;
    }
    const picked = await settlePromise(() => api.dialogs.pickFolder());
    if (picked._tag === "Success" && typeof picked.value === "string" && picked.value.trim()) {
      await addLocalFolder(picked.value);
    }
  };

  const removeLocalFolder = (folderPath: string) => {
    if (!studio) return;
    void updateProject({
      environmentId,
      input: {
        projectId: studio.id,
        untrackFolders: [folderPath],
      },
    });
  };

  const createNote = async () => {
    if (!studio || savingNote) return;
    const fileName = sanitizeNoteFileName(newNoteName);
    if (!fileName) return;
    const relativePath = `${STUDIO_FILES_DIR}/${fileName}`;
    const heading = newNoteName.trim().replace(/\.[a-z0-9]{1,8}$/i, "");
    setSavingNote(true);
    const result = await writeFile({
      environmentId,
      input: {
        cwd: studio.workspaceRoot,
        relativePath,
        contents: fileName.endsWith(".md") ? `# ${heading}\n\n` : "",
      },
    });
    setSavingNote(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create file`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setNewNoteName("");
    setAddingNote(false);
    refreshStudioFiles();
    useRightPanelStore.getState().openFile(threadRef, relativePath);
  };

  const uploadTextFiles = async (fileList: FileList | ReadonlyArray<File>) => {
    if (!studio) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    let uploadedCount = 0;
    let lastPath: string | null = null;
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`File too large`,
            description: gt`${{ name: file.name }} exceeds the 1 MB text upload limit.`,
          }),
        );
        continue;
      }
      const safeName = file.name.replace(/[/\\]+/g, "-").trim();
      if (!safeName) continue;
      const contents = await file.text();
      const relativePath = `${STUDIO_FILES_DIR}/${safeName}`;
      const result = await writeFile({
        environmentId,
        input: {
          cwd: studio.workspaceRoot,
          relativePath,
          contents,
        },
      });
      if (result._tag === "Success") {
        uploadedCount += 1;
        lastPath = relativePath;
      } else if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save ${{ name: file.name }}`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
    }
    if (uploadedCount > 0) {
      refreshStudioFiles();
      if (uploadedCount === 1 && lastPath) {
        useRightPanelStore.getState().openFile(threadRef, lastPath);
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Added ${{ count: uploadedCount }} files to Studio`,
          }),
        );
      }
    }
  };

  const convertBackToProject = async () => {
    if (!studio) return;
    await updateProject({
      environmentId,
      input: {
        projectId: studio.id,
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

  const handleDeleteStudio = async () => {
    if (!studio || deletingStudio) return;
    const studioThreadCount = allThreads.filter(
      (thread) => thread.environmentId === environmentId && thread.projectId === studio.id,
    ).length;
    const confirmText = [
      gt`Delete Studio "${{ title: studio.title }}"?`,
      studioThreadCount > 0
        ? gt`This removes the Studio and its ${{ count: studioThreadCount }} threads from Cue. Files on disk are kept.`
        : gt`This removes the Studio from Cue. Files on disk are kept.`,
    ].join("\n");
    const api = readLocalApi();
    const confirmed = api
      ? await settlePromise(() => api.dialogs.confirm(confirmText, { variant: "destructive" }))
      : { _tag: "Success" as const, value: window.confirm(confirmText) };
    if (confirmed._tag === "Failure" || !confirmed.value) return;

    setDeletingStudio(true);
    const result = await deleteProject({
      environmentId,
      input: { projectId: studio.id },
    });
    setDeletingStudio(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not delete Studio`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    void router.navigate({ to: "/studios", search: {} });
  };

  const studioFiles = AsyncResult.match(filesResult, {
    onInitial: () => [],
    onFailure: () => [],
    onSuccess: ({ value }) => value.entries.filter((entry) => entry.kind === "file"),
  });

  const memoryFiles = AsyncResult.match(memoryResult, {
    onInitial: () => [],
    onFailure: () => [],
    onSuccess: ({ value }) => value.entries.filter((entry) => entry.kind === "file"),
  });

  const createMemoryFile = async () => {
    if (!studio || savingMemory) return;
    const fileName = sanitizeNoteFileName(newMemoryName);
    if (!fileName) return;
    const relativePath = `${STUDIO_MEMORY_DIR}/${fileName}`;
    setSavingMemory(true);
    const result = await writeFile({
      environmentId,
      input: {
        cwd: studio.workspaceRoot,
        relativePath,
        contents: `# ${fileName.replace(/\.[^.]+$/, "")}\n\n`,
      },
    });
    setSavingMemory(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create memory file`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setNewMemoryName("");
    setAddingMemory(false);
    appAtomRegistry.refresh(memoryDirAtom);
    useRightPanelStore.getState().openFile(threadRef, relativePath);
  };

  const defaultScheduleModel =
    allThreads.find(
      (thread) => thread.environmentId === environmentId && thread.id === threadRef.threadId,
    )?.modelSelection ??
    studio?.defaultModelSelection ??
    null;

  const createInlineSchedule = async () => {
    if (!studio || savingSchedule || !defaultScheduleModel) return;
    const title = scheduleTitle.trim();
    const prompt = schedulePrompt.trim();
    if (!title || !prompt) return;
    setSavingSchedule(true);
    const result = await upsertScheduledTask({
      environmentId,
      input: {
        title,
        prompt,
        enabled: true,
        schedule: buildInlineSchedule(scheduleCadence, scheduleTime),
        projectId: studio.id,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: defaultScheduleModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      },
    });
    setSavingSchedule(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create scheduled task`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setScheduleTitle("");
    setSchedulePrompt("");
    setAddingSchedule(false);
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Scheduled task created`,
      }),
    );
  };

  const handleToggleSchedule = (task: ScheduledTask) => {
    void setScheduledTaskEnabled({
      environmentId,
      input: { id: task.id, enabled: !task.enabled },
    });
  };

  const handleRunScheduleNow = async (task: ScheduledTask) => {
    if (runningScheduleId !== null) return;
    setRunningScheduleId(task.id);
    const result = await runScheduledTaskNow({
      environmentId,
      input: { id: task.id },
    });
    setRunningScheduleId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not run scheduled task`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Started ${{ title: task.title }}`,
      }),
    );
  };

  const rootDocs = AsyncResult.match(rootEntriesResult, {
    onInitial: () => [],
    onFailure: () => [],
    onSuccess: ({ value }) =>
      value.entries.filter(
        (entry) =>
          entry.kind === "file" &&
          entry.path !== STUDIO_INSTRUCTIONS_PATH &&
          /\.(md|mdx|txt)$/i.test(entry.path),
      ),
  });

  const allContextFiles = [...studioFiles, ...rootDocs];
  const trackedFolders = studio?.trackedFolders ?? [];
  const hasAnyContextItems =
    linkedProjects.length > 0 || trackedFolders.length > 0 || allContextFiles.length > 0;

  const studioSchedules = AsyncResult.match(scheduledTasksResult, {
    onInitial: () => [],
    onFailure: () => [],
    onSuccess: ({ value }) =>
      value.tasks.filter((task) => projectId !== null && task.projectId === projectId),
  });

  if (!studio) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        <T>Studio context unavailable.</T>
      </div>
    );
  }

  return (
    <div data-testid="studio-context-panel" className="flex h-full min-h-0 flex-col bg-background">
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-6 p-4">
          {/* Clean Studio header with ··· overflow menu */}
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-label={gt`Change Studio icon`}
              onClick={() => setIconPickerOpen(true)}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-muted/70 transition-colors hover:bg-muted"
            >
              {studio.projectIcon || studio.faviconPath ? (
                <ProjectFavicon project={studio} className="size-4" />
              ) : (
                <LayersIcon className="size-4 text-muted-foreground" />
              )}
            </button>

            {editingTitle ? (
              <form
                className="flex min-w-0 flex-1 items-center gap-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveTitle();
                }}
              >
                <input
                  type="text"
                  autoFocus
                  maxLength={200}
                  value={titleDraft}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setEditingTitle(false);
                  }}
                  className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2 py-1 text-sm font-medium text-foreground outline-none focus:border-ring"
                />
                <Button type="submit" size="icon-xs" variant="ghost" aria-label={gt`Save name`}>
                  <CheckIcon className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Cancel rename`}
                  onClick={() => setEditingTitle(false)}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </form>
            ) : (
              <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                <h2 className="truncate text-sm font-semibold text-foreground">{studio.title}</h2>
                <Menu>
                  <MenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={gt`Studio settings`}
                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      />
                    }
                  >
                    <MoreHorizontalIcon className="size-4" />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem
                      onClick={() => {
                        setTitleDraft(studio.title);
                        setEditingTitle(true);
                      }}
                    >
                      <PencilIcon className="size-4" />
                      <T>Rename</T>
                    </MenuItem>
                    <MenuItem onClick={() => setIconPickerOpen(true)}>
                      <PaletteIcon className="size-4" />
                      <T>Change icon</T>
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem onClick={() => void convertBackToProject()}>
                      <Undo2Icon className="size-4" />
                      <T>Convert to project</T>
                    </MenuItem>
                    <MenuItem
                      onClick={() =>
                        void updateProject({
                          environmentId,
                          input: {
                            projectId: studio.id,
                            archived: studio.archivedAt == null,
                          },
                        })
                      }
                    >
                      {studio.archivedAt == null ? (
                        <>
                          <ArchiveIcon className="size-4" />
                          <T>Archive Studio</T>
                        </>
                      ) : (
                        <>
                          <ArchiveRestoreIcon className="size-4" />
                          <T>Restore Studio</T>
                        </>
                      )}
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      variant="destructive"
                      disabled={deletingStudio}
                      onClick={() => void handleDeleteStudio()}
                    >
                      <Trash2Icon className="size-4" />
                      {deletingStudio ? <T>Deleting…</T> : <T>Delete Studio</T>}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
            )}
          </div>

          {/* Unified Context section: linked projects, local folders, files & notes */}
          <section
            onDragOver={(event) => {
              event.preventDefault();
              setDraggingFiles(true);
            }}
            onDragLeave={() => setDraggingFiles(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDraggingFiles(false);
              if (event.dataTransfer.files.length > 0) {
                void uploadTextFiles(event.dataTransfer.files);
              }
            }}
            className={cn(
              "flex flex-col gap-2 rounded-2xl transition-colors",
              draggingFiles && "bg-muted/40 ring-2 ring-primary/40",
            )}
          >
            <div className="flex items-center justify-between gap-2 px-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                <T>Files &amp; folders</T>
              </h3>
              <div className="flex items-center gap-0.5">
                {linkableProjects.length > 0 ? (
                  <Popover
                    open={linkPopoverOpen}
                    onOpenChange={(nextOpen) => {
                      setLinkPopoverOpen(nextOpen);
                      if (!nextOpen) setLinkQuery("");
                    }}
                  >
                    <PopoverTrigger
                      render={
                        <button
                          type="button"
                          className="cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        />
                      }
                    >
                      <T>Link project</T>
                    </PopoverTrigger>
                    <PopoverPopup align="end" width="sm" padding="compact">
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center gap-1.5 rounded-lg bg-muted/50 px-2 py-1.5">
                          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <input
                            type="text"
                            autoFocus
                            placeholder={gt`Search coding projects…`}
                            value={linkQuery}
                            onChange={(event) => setLinkQuery(event.target.value)}
                            className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                          />
                        </div>
                        <ScrollArea className="max-h-52">
                          <div className="flex flex-col gap-0.5 pe-1">
                            {filteredLinkable.map((project) => {
                              const linked = linkedIds.includes(project.id);
                              return (
                                <button
                                  key={project.id}
                                  type="button"
                                  onClick={() => toggleLinkedProject(project.id)}
                                  className={cn(
                                    "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted",
                                    linked
                                      ? "font-medium text-foreground"
                                      : "text-muted-foreground",
                                  )}
                                >
                                  <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                                  <span className="min-w-0 flex-1 truncate">{project.title}</span>
                                  {linked ? (
                                    <CheckIcon className="size-3.5 shrink-0 text-primary" />
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </ScrollArea>
                      </div>
                    </PopoverPopup>
                  </Popover>
                ) : null}

                <Menu>
                  <MenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={gt`Add to context`}
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      />
                    }
                  >
                    <PlusIcon className="size-3.5" />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem onClick={() => setAddingNote(true)}>
                      <FilePlus2Icon className="size-4" />
                      <T>New note</T>
                    </MenuItem>
                    <MenuItem onClick={() => fileUploadInputRef.current?.click()}>
                      <UploadIcon className="size-4" />
                      <T>Upload files</T>
                    </MenuItem>
                    <MenuItem onClick={() => void pickLocalFolder()}>
                      <FolderPlusIcon className="size-4" />
                      <T>Add local folder</T>
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      onClick={() => useRightPanelStore.getState().open(threadRef, "files")}
                    >
                      <FolderOpenIcon className="size-4" />
                      <T>Browse Studio folder</T>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
              <input
                ref={fileUploadInputRef}
                type="file"
                multiple
                className="hidden"
                accept=".md,.mdx,.txt,.json,.csv,.tsv,.yaml,.yml,.toml,.xml,.html,.css,.js,.ts,.tsx,.py,.sql,.sh"
                onChange={(event) => {
                  const files = event.target.files;
                  if (files && files.length > 0) {
                    void uploadTextFiles(files);
                  }
                  event.target.value = "";
                }}
              />
            </div>

            {addingNote ? (
              <form
                className="flex items-center gap-1.5 rounded-xl bg-muted/50 px-2.5 py-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void createNote();
                }}
              >
                <input
                  type="text"
                  autoFocus
                  placeholder={gt`launch-checklist.md`}
                  value={newNoteName}
                  onChange={(event) => setNewNoteName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setAddingNote(false);
                  }}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                <Button type="submit" size="xs" disabled={!newNoteName.trim() || savingNote}>
                  {savingNote ? <T>Saving…</T> : <T>Create</T>}
                </Button>
                <button
                  type="button"
                  aria-label={gt`Cancel`}
                  onClick={() => setAddingNote(false)}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </form>
            ) : null}

            {addingFolder ? (
              <form
                className="flex items-center gap-1.5 rounded-xl bg-muted/50 px-2.5 py-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addLocalFolder(folderPathDraft);
                }}
              >
                <input
                  type="text"
                  autoFocus
                  placeholder={gt`/path/to/local/folder`}
                  value={folderPathDraft}
                  onChange={(event) => setFolderPathDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setAddingFolder(false);
                  }}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                <Button type="submit" size="xs" disabled={!folderPathDraft.trim()}>
                  <T>Add</T>
                </Button>
                <button
                  type="button"
                  aria-label={gt`Cancel`}
                  onClick={() => setAddingFolder(false)}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </form>
            ) : null}

            {hasAnyContextItems ? (
              <div className="flex flex-col gap-0.5">
                {linkedProjects.map((project) => (
                  <div
                    key={project.id}
                    className="group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/50"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-success/12">
                        <ProjectFavicon project={project} className="size-3.5" />
                      </span>
                      <span className="truncate text-sm text-foreground">{project.title}</span>
                    </span>
                    <button
                      type="button"
                      aria-label={gt`Unlink ${{ title: project.title }}`}
                      onClick={() => toggleLinkedProject(project.id)}
                      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                ))}

                {trackedFolders.map((folder) => (
                  <div
                    key={folder.path}
                    className="group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/50"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-success/12 text-success">
                        <FolderIcon className="size-3.5" />
                      </span>
                      <span className="truncate text-sm text-foreground">{folder.name}</span>
                    </span>
                    <button
                      type="button"
                      aria-label={gt`Remove folder ${{ name: folder.name }}`}
                      onClick={() => removeLocalFolder(folder.path)}
                      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                ))}

                {allContextFiles.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => useRightPanelStore.getState().openFile(threadRef, entry.path)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted/50"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-error/12 text-error">
                        <FileTextIcon className="size-3.5" />
                      </span>
                      <span className="truncate text-sm text-foreground">
                        {entry.path.replace(/^files\//, "")}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileUploadInputRef.current?.click()}
                className="w-full cursor-pointer rounded-xl border border-dashed border-border/75 px-4 py-6 text-center text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
              >
                <T>Drop files here, or click + to add notes, folders, or linked projects</T>
              </button>
            )}
          </section>

          {/* Soft-surface Instructions */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                <T>Instructions</T>
              </h3>
              {instructionsDirty ? (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={savingInstructions}
                    onClick={() => setDraftInstructions(null)}
                  >
                    <T>Discard</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={savingInstructions}
                    onClick={() => void saveInstructions()}
                  >
                    <SaveIcon className="size-3" />
                    {savingInstructions ? <T>Saving…</T> : <T>Save</T>}
                  </Button>
                </div>
              ) : null}
            </div>
            <textarea
              rows={5}
              placeholder={gt`Add rules, preferences, or goals shared across every thread in this Studio…`}
              value={instructionsValue}
              readOnly={
                savingInstructions ||
                !loadedInstructions ||
                loadedInstructions.truncated ||
                loadedInstructions.readOnly
              }
              onChange={(event) => {
                if (!loadedInstructions) return;
                const text = event.target.value;
                const base = draftInstructions?.base ?? loadedInstructions;
                setDraftInstructions(text === loadedInstructions.contents ? null : { text, base });
              }}
              onKeyDown={(event) => {
                if (
                  (event.metaKey || event.ctrlKey) &&
                  event.key === "Enter" &&
                  instructionsDirty
                ) {
                  event.preventDefault();
                  void saveInstructions();
                }
              }}
              className="w-full resize-y rounded-xl border border-transparent bg-muted/45 px-3 py-2.5 text-sm leading-relaxed text-foreground transition-colors outline-none placeholder:text-muted-foreground/70 focus:border-border focus:bg-background"
            />
          </section>

          {/* Self-updating Studio Memory */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                <T>Memory</T>
              </h3>
              <button
                type="button"
                aria-label={gt`Add memory file`}
                onClick={() => setAddingMemory((value) => !value)}
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <PlusIcon className="size-3.5" />
              </button>
            </div>

            {addingMemory ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void createMemoryFile();
                }}
                className="flex items-center gap-1.5 rounded-xl bg-muted/45 px-2.5 py-1.5"
              >
                <input
                  type="text"
                  autoFocus
                  placeholder={gt`e.g. preferences.md or decisions.md`}
                  value={newMemoryName}
                  onChange={(event) => setNewMemoryName(event.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                <Button
                  type="submit"
                  size="xs"
                  disabled={savingMemory || newMemoryName.trim().length === 0}
                >
                  <T>Add</T>
                </Button>
                <button
                  type="button"
                  aria-label={gt`Cancel`}
                  onClick={() => {
                    setAddingMemory(false);
                    setNewMemoryName("");
                  }}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </form>
            ) : null}

            {memoryFiles.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {memoryFiles.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => useRightPanelStore.getState().openFile(threadRef, entry.path)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted/50"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-guest/12 text-guest">
                        <BrainIcon className="size-3.5" />
                      </span>
                      <span className="truncate text-sm text-foreground">
                        {entry.path.replace(/^memory\//, "")}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="px-1 text-xs text-muted-foreground/80">
                <T>
                  Studio threads automatically save durable learnings here so future threads inherit
                  them.
                </T>
              </p>
            )}
          </section>

          {/* Scheduled tasks section with inline creation and quick actions */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                <T>Scheduled tasks</T>
              </h3>
              <div className="flex items-center gap-1">
                {defaultScheduleModel ? (
                  <button
                    type="button"
                    aria-label={gt`New scheduled task`}
                    onClick={() => setAddingSchedule((value) => !value)}
                    className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <PlusIcon className="size-3.5" />
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() =>
                    void router.navigate({
                      to: "/settings/scheduled-tasks",
                    })
                  }
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <T>Manage</T>
                </button>
              </div>
            </div>

            {addingSchedule ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void createInlineSchedule();
                }}
                className="flex flex-col gap-2 rounded-xl border border-border/60 bg-muted/35 p-2.5"
              >
                <input
                  type="text"
                  autoFocus
                  placeholder={gt`Task title (e.g. Morning standup summary)`}
                  value={scheduleTitle}
                  onChange={(event) => setScheduleTitle(event.target.value)}
                  className="w-full rounded-lg bg-background px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                <textarea
                  rows={2}
                  placeholder={gt`What should run on schedule?`}
                  value={schedulePrompt}
                  onChange={(event) => setSchedulePrompt(event.target.value)}
                  className="w-full resize-none rounded-lg bg-background px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ["daily", gt`Daily`],
                      ["weekdays", gt`Weekdays`],
                      ["weekly", gt`Weekly`],
                      ["hourly", gt`Hourly`],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setScheduleCadence(value)}
                      className={cn(
                        "cursor-pointer rounded-md px-2 py-1 text-2xs font-medium transition-colors",
                        scheduleCadence === value
                          ? "bg-foreground text-background"
                          : "bg-background text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                  {scheduleCadence !== "hourly" ? (
                    <input
                      type="time"
                      aria-label={gt`Time of day`}
                      value={scheduleTime}
                      onChange={(event) => setScheduleTime(event.target.value)}
                      className="rounded-md bg-background px-2 py-0.5 text-2xs text-foreground outline-none"
                    />
                  ) : null}
                </div>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setAddingSchedule(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    disabled={
                      savingSchedule ||
                      scheduleTitle.trim().length === 0 ||
                      schedulePrompt.trim().length === 0
                    }
                  >
                    {savingSchedule ? <T>Saving…</T> : <T>Create</T>}
                  </Button>
                </div>
              </form>
            ) : null}

            {studioSchedules.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {studioSchedules.map((task) => (
                  <div
                    key={task.id}
                    className={cn(
                      "group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-muted/50",
                      !task.enabled && "opacity-60",
                    )}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-info/12 text-info">
                        <CalendarClockIcon className="size-3.5" />
                      </span>
                      <span className="truncate text-foreground">{task.title}</span>
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground group-hover:hidden">
                      {task.enabled ? scheduleLabel(task.schedule, timestampFormat) : <T>Paused</T>}
                    </span>
                    <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex focus-within:flex">
                      <button
                        type="button"
                        aria-label={gt`Run ${{ title: task.title }} now`}
                        disabled={runningScheduleId !== null}
                        onClick={() => void handleRunScheduleNow(task)}
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
                      >
                        <PlayIcon className="size-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={
                          task.enabled
                            ? gt`Pause ${{ title: task.title }}`
                            : gt`Resume ${{ title: task.title }}`
                        }
                        onClick={() => handleToggleSchedule(task)}
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                      >
                        {task.enabled ? (
                          <PauseIcon className="size-3" />
                        ) : (
                          <CheckIcon className="size-3" />
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : !addingSchedule ? (
              <p className="px-1 text-xs text-muted-foreground/80">
                <T>No recurring tasks yet.</T>
              </p>
            ) : null}
          </section>
        </div>
      </ScrollArea>

      {iconPickerOpen ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={studio.projectIcon ?? null}
            projectName={studio.title}
            title={gt`Choose Studio icon`}
            open={iconPickerOpen}
            onOpenChange={setIconPickerOpen}
            onSelect={handleSelectIcon}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
