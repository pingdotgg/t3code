import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectIconOverride,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CalendarClockIcon,
  CheckIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LayersIcon,
  PencilIcon,
  SaveIcon,
  Trash2Icon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProject, useVisibleThreadShells } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { LinkedProjectsPicker } from "./LinkedProjectsPicker";

const ProjectIconPickerDialog = lazy(() =>
  import("~/components/settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const STUDIO_INSTRUCTIONS_PATH = "INSTRUCTIONS.md";
const STUDIO_FILES_DIR = "files";
const MAX_UPLOAD_BYTES = 1_000_000;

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
  const allThreads = useVisibleThreadShells();

  const workspaceRoot = studio?.workspaceRoot ?? ".";

  const instructionsAtom = projectEnvironment.readFile({
    environmentId,
    input: { cwd: workspaceRoot, relativePath: STUDIO_INSTRUCTIONS_PATH },
  });
  const instructionsResult = useAtomValue(instructionsAtom);

  const filesDirAtom = projectEnvironment.listEntries({
    environmentId,
    input: { cwd: workspaceRoot, directoryPath: STUDIO_FILES_DIR },
  });
  const filesResult = useAtomValue(filesDirAtom);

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

  const loadedInstructions = AsyncResult.match(instructionsResult, {
    onInitial: () => "",
    onFailure: () => "",
    onSuccess: ({ value }) =>
      value.exists && typeof value.contents === "string" ? value.contents : "",
  });

  const [draftInstructions, setDraftInstructions] = useState<string | null>(null);
  const [savingInstructions, setSavingInstructions] = useState(false);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [iconPickerOpen, setIconPickerOpen] = useState(false);

  const [addingNote, setAddingNote] = useState(false);
  const [newNoteName, setNewNoteName] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileUploadInputRef = useRef<HTMLInputElement>(null);

  const [addingFolder, setAddingFolder] = useState(false);
  const [folderPathDraft, setFolderPathDraft] = useState("");

  const [deletingStudio, setDeletingStudio] = useState(false);

  const instructionsValue = draftInstructions ?? loadedInstructions;
  const instructionsDirty =
    draftInstructions !== null && draftInstructions.trim() !== loadedInstructions.trim();

  const refreshStudioFiles = () => {
    appAtomRegistry.refresh(filesDirAtom);
    appAtomRegistry.refresh(rootEntriesAtom);
  };

  const saveInstructions = async () => {
    if (!studio || savingInstructions) return;
    setSavingInstructions(true);
    const result = await writeFile({
      environmentId,
      input: {
        cwd: studio.workspaceRoot,
        relativePath: STUDIO_INSTRUCTIONS_PATH,
        contents:
          instructionsValue.endsWith("\n") || instructionsValue.length === 0
            ? instructionsValue
            : `${instructionsValue}\n`,
      },
    });
    setSavingInstructions(false);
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
    appAtomRegistry.refresh(instructionsAtom);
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
        <div className="flex flex-col gap-3 p-3">
          {/* Studio identity (icon + rename) */}
          <section className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-card p-3">
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Change Studio icon`}
                    onClick={() => setIconPickerOpen(true)}
                    className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border/60 bg-secondary/50 transition-colors hover:border-border hover:bg-secondary"
                  />
                }
              >
                {studio.projectIcon || studio.faviconPath ? (
                  <ProjectFavicon project={studio} className="size-5" />
                ) : (
                  <LayersIcon className="size-4 text-muted-foreground" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Change icon</T>
              </TooltipPopup>
            </Tooltip>

            {editingTitle ? (
              <form
                className="flex min-w-0 flex-1 items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveTitle();
                }}
              >
                <Input
                  size="sm"
                  autoFocus
                  maxLength={200}
                  value={titleDraft}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setEditingTitle(false);
                  }}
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
                <div className="min-w-0">
                  <h2 className="truncate text-sm font-semibold text-foreground">{studio.title}</h2>
                  <p className="truncate font-mono text-3xs text-muted-foreground">
                    {studio.workspaceRoot}
                  </p>
                </div>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Rename Studio`}
                        onClick={() => {
                          setTitleDraft(studio.title);
                          setEditingTitle(true);
                        }}
                      />
                    }
                  >
                    <PencilIcon className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup side="left">
                    <T>Rename Studio</T>
                  </TooltipPopup>
                </Tooltip>
              </div>
            )}
          </section>

          {/* Instructions */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Instructions</T>
              </h3>
              <span className="text-2xs text-muted-foreground">
                <T>Shared with all threads</T>
              </span>
            </div>
            <Textarea
              size="sm"
              rows={4}
              placeholder={gt`Add context, rules, or goals for this Studio…`}
              value={instructionsValue}
              onChange={(event) => setDraftInstructions(event.target.value)}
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
            />
            {instructionsDirty ? (
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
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
          </section>

          {/* Linked coding projects & local folders */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Linked projects &amp; folders</T>
              </h3>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void pickLocalFolder()}
              >
                <FolderPlusIcon className="size-3" />
                <T>Add folder</T>
              </Button>
            </div>
            <LinkedProjectsPicker
              environmentId={environmentId}
              selectedIds={linkedIds}
              onToggle={toggleLinkedProject}
              size="sm"
            />
            {addingFolder ? (
              <form
                className="flex items-center gap-1.5 pt-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addLocalFolder(folderPathDraft);
                }}
              >
                <Input
                  size="sm"
                  autoFocus
                  placeholder={gt`/path/to/local/folder`}
                  value={folderPathDraft}
                  onChange={(event) => setFolderPathDraft(event.target.value)}
                />
                <Button type="submit" size="xs" disabled={!folderPathDraft.trim()}>
                  <T>Add</T>
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Cancel`}
                  onClick={() => setAddingFolder(false)}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </form>
            ) : null}
            {(studio.trackedFolders?.length ?? 0) > 0 ? (
              <div className="mt-1 flex flex-col gap-1 border-t border-border/50 pt-2">
                {studio.trackedFolders?.map((folder) => (
                  <div
                    key={folder.path}
                    className="group flex items-center justify-between gap-2 text-2xs text-muted-foreground"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <FolderIcon className="size-3.5 shrink-0" />
                      <span className="truncate font-mono">{folder.name}</span>
                    </span>
                    <button
                      type="button"
                      aria-label={gt`Remove folder ${{ name: folder.name }}`}
                      onClick={() => removeLocalFolder(folder.path)}
                      className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          {/* Files & notes */}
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
              "flex flex-col gap-2 rounded-lg border bg-card p-3 transition-colors",
              draggingFiles ? "border-primary bg-secondary/40" : "border-border/70",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Files &amp; notes</T>
              </h3>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setAddingNote((current) => !current)}
                >
                  <FilePlus2Icon className="size-3" />
                  <T>Note</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => fileUploadInputRef.current?.click()}
                >
                  <UploadIcon className="size-3" />
                  <T>Upload</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => useRightPanelStore.getState().open(threadRef, "files")}
                >
                  <FolderOpenIcon className="size-3" />
                  <T>Browse</T>
                </Button>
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
                className="flex items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void createNote();
                }}
              >
                <Input
                  size="sm"
                  autoFocus
                  placeholder={gt`e.g. launch-checklist.md`}
                  value={newNoteName}
                  onChange={(event) => setNewNoteName(event.target.value)}
                />
                <Button type="submit" size="xs" disabled={!newNoteName.trim() || savingNote}>
                  {savingNote ? <T>Saving…</T> : <T>Create</T>}
                </Button>
              </form>
            ) : null}

            {allContextFiles.length > 0 ? (
              <div className="flex flex-col gap-1">
                {allContextFiles.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => useRightPanelStore.getState().openFile(threadRef, entry.path)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-secondary"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{entry.path.replace(/^files\//, "")}</span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-2xs text-muted-foreground">
                <T>
                  Drop text or markdown files here, create a note, or let agents save deliverables
                  to <Var>files/</Var>.
                </T>
              </p>
            )}
          </section>

          {/* Scheduled tasks */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Scheduled tasks</T>
              </h3>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() =>
                  void router.navigate({
                    to: "/settings/scheduled-tasks",
                  })
                }
              >
                <CalendarClockIcon className="size-3" />
                <T>Manage</T>
              </Button>
            </div>
            {studioSchedules.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {studioSchedules.map((task) => (
                  <div key={task.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate text-foreground">{task.title}</span>
                    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-3xs text-muted-foreground">
                      {scheduleLabel(task.schedule, timestampFormat)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-2xs text-muted-foreground">
                <T>No recurring tasks for this Studio yet.</T>
              </p>
            )}
          </section>

          {/* Studio management / reverse states */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <h3 className="text-xs font-semibold text-foreground">
              <T>Manage Studio</T>
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void convertBackToProject()}
              >
                <Undo2Icon className="size-3" />
                <T>Convert to project</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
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
                    <ArchiveIcon className="size-3" />
                    <T>Archive</T>
                  </>
                ) : (
                  <>
                    <ArchiveRestoreIcon className="size-3" />
                    <T>Restore</T>
                  </>
                )}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive-outline"
                disabled={deletingStudio}
                onClick={() => void handleDeleteStudio()}
              >
                <Trash2Icon className="size-3" />
                {deletingStudio ? <T>Deleting…</T> : <T>Delete</T>}
              </Button>
            </div>
          </section>
        </div>
      </ScrollArea>

      {iconPickerOpen ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={studio.projectIcon ?? null}
            projectName={studio.title}
            open={iconPickerOpen}
            onOpenChange={setIconPickerOpen}
            onSelect={handleSelectIcon}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
