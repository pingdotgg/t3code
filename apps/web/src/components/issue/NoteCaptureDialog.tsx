import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, IssueTrackerKind } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { PaperclipIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { requestConfirmDialog } from "~/confirmDialog";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import {
  releaseAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "~/lib/attachmentUploadState";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import type { ComposerFileAttachment } from "~/composerDraftStore";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { issueEnvironment, refreshIssueLists, useIssueFilterCandidates } from "~/state/issues";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { makeWorkspaceFileDropHandlers, splitTransferredFiles } from "../chat/workspaceFileDrop";
import {
  composerFileAttachmentMimeType,
  fileAttachmentStagingLimit,
} from "../chat/composerAttachmentFiles";
import { NoteBodyField } from "../notes/NoteBodyField";
import { NoteImageStrip } from "../notes/NoteImageStrip";
import { NoteLabelsPicker } from "../notes/NoteLabelsPicker";
import { NoteRepositoryPicker } from "../notes/NoteRepositoryPicker";
import { NoteTitleField } from "../notes/NoteTitleField";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Kbd } from "../ui/kbd";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  NOTES_TRACKER,
  NOTE_MAX_FILES,
  buildNoteCreateInput,
  defaultNoteRepository,
  hasUnsavedNoteContent,
  noteFileStatus,
  noteListInput,
  noteSaveBlock,
  resolveNoteCaptureTarget,
  runNoteSave,
  summarizeNoteUploads,
  type NoteCaptureTarget,
  type NoteSaveAttempt,
} from "./noteCapture.logic";

const SAVE_TIMEOUT_MS = 30_000;

const useNoteCaptureStore = create<{ readonly open: boolean }>(() => ({ open: false }));

export function openNoteCapture(): void {
  useNoteCaptureStore.setState({ open: true });
}

function closeNoteCapture(): void {
  useNoteCaptureStore.setState({ open: false });
}

export function NoteCaptureDialogHost() {
  const open = useNoteCaptureStore((state) => state.open);
  return open ? <NoteCaptureDialog /> : null;
}

function NoteCaptureDialog() {
  const { environments } = useEnvironments();
  const projects = useProjects();
  const { activeThread, activeDraftThread } = useHandleNewThread();
  const currentEnvironmentId = activeThread?.environmentId ?? activeDraftThread?.environmentId;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId;
  // Fixed on open: files upload to one environment, so a later reconnect must not move the note.
  const [resolution] = useState(() => {
    const currentProject = projects.find(
      (project) =>
        project.environmentId === currentEnvironmentId && project.id === currentProjectId,
    );
    return resolveNoteCaptureTarget({
      current: currentProject
        ? { environmentId: currentProject.environmentId, projectId: currentProject.id }
        : null,
      environments: environments.map((environment) => ({
        environmentId: environment.environmentId,
        supportsIssues:
          environment.connection.phase === "connected" &&
          environment.serverConfig?.environment.capabilities.issues === true,
      })),
      projects: projects.map((project) => ({
        environmentId: project.environmentId,
        projectId: project.id,
      })),
    });
  });

  if (resolution.status === "ready") {
    return <NoteCaptureForm target={resolution.target} projects={projects} />;
  }
  return (
    <NoteCaptureUnavailable
      environmentLabel={
        environments.find((environment) => environment.environmentId === resolution.environmentId)
          ?.label ?? null
      }
    />
  );
}

function NoteCaptureUnavailable({ environmentLabel }: { environmentLabel: string | null }) {
  const gt = useGT();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeNoteCapture())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>New note</T>
          </DialogTitle>
          <DialogDescription>
            {environmentLabel === null ? (
              <T>
                Notes need a connected environment that supports issues. Connect one, then try
                again.
              </T>
            ) : (
              gt(
                "Notes cannot be saved to {environment} right now. Reconnect it, then try again.",
                {
                  environment: environmentLabel,
                },
              )
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={closeNoteCapture}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type CaptureFile = ComposerFileAttachment & { readonly previewUrl: string | null };

function releaseCaptureFile(file: CaptureFile) {
  if (file.previewUrl !== null) URL.revokeObjectURL(file.previewUrl);
  releaseAttachmentUpload(file.id);
}

function NoteCaptureForm({
  target,
  projects,
}: {
  target: NoteCaptureTarget;
  projects: ReturnType<typeof useProjects>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, projectId } = target;
  const environmentProjects = projects.filter((project) => project.environmentId === environmentId);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [repository, setRepository] = useState<string | null>(
    () =>
      defaultNoteRepository(
        environmentProjects.find((project) => project.id === projectId)?.repositoryIdentity,
      ) || null,
  );
  const repositoryOptions = [
    ...new Set(
      environmentProjects
        .map((project) => defaultNoteRepository(project.repositoryIdentity))
        .filter(Boolean),
    ),
  ];
  const [labels, setLabels] = useState<ReadonlyArray<string>>([]);
  const candidates = useIssueFilterCandidates([
    {
      environmentId,
      input: {
        projectId,
        tracker: IssueTrackerKind.make(NOTES_TRACKER),
        host: NOTES_TRACKER,
        scope: NOTES_TRACKER,
      },
    },
  ]);
  const [files, setFiles] = useState<ReadonlyArray<CaptureFile>>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const saveInFlight = useRef(false);
  const confirmingDiscard = useRef(false);
  const attempt = useRef<NoteSaveAttempt | null>(null);
  const stagedFiles = useRef(new Map<string, CaptureFile>());
  const fileInput = useRef<HTMLInputElement>(null);
  const titleContainer = useRef<HTMLDivElement>(null);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const serverConfig = useServerConfigs().get(environmentId);
  const createNote = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const updateNote = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const listNotes = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases staged object URLs held until unmount
  useEffect(() => {
    const staged = stagedFiles.current;
    return () => {
      for (const file of staged.values()) releaseCaptureFile(file);
      staged.clear();
    };
  }, []);

  const summary = summarizeNoteUploads(files, uploads, environmentId);
  const block = noteSaveBlock({ title, body, saving, hasTarget: true, uploads: summary });
  const fileLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown: serverConfig !== undefined,
    supportsAttachmentUploads: serverConfig !== undefined,
    maxFileAttachmentBytes:
      serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes === undefined
        ? null
        : clampFileAttachmentUploadBytes(
            serverConfig.environment.capabilities.fileAttachments.maxUploadBytes,
          ),
  });

  const addFiles = (incoming: ReadonlyArray<File>) => {
    if (saveInFlight.current || incoming.length === 0) return;
    const accepted: CaptureFile[] = [];
    let error: string | null = null;
    for (const file of incoming) {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
        error = gt("This connection cannot upload attachments.");
      } else if (fileLimit === null) {
        error = gt("This server does not support file attachments.");
      } else if (stagedFiles.current.size + accepted.length >= NOTE_MAX_FILES) {
        error = gt("A note can have up to {max} files.", { max: NOTE_MAX_FILES });
      } else if (file.size <= 0) {
        error = gt("''{name}'' is empty or could not be read.", { name: file.name });
      } else if (file.size > fileLimit) {
        error = fileAttachmentTooLargeMessage(file.name, fileLimit, m);
      } else {
        const mimeType = composerFileAttachmentMimeType(file);
        accepted.push({
          type: "file",
          id: randomUUID(),
          name: file.name || "file",
          mimeType,
          sizeBytes: file.size,
          previewUrl: mimeType.startsWith("image/") ? URL.createObjectURL(file) : null,
          file:
            file.type === mimeType
              ? file
              : new File([file], file.name, { type: mimeType, lastModified: file.lastModified }),
        });
      }
    }
    setFileError(error);
    if (accepted.length === 0) return;
    setFiles((current) => [...current, ...accepted]);
    for (const image of accepted) {
      stagedFiles.current.set(image.id, image);
      startAttachmentUpload({ environmentId, image });
    }
  };

  const removeFile = (id: string) => {
    const file = stagedFiles.current.get(id);
    if (!file || saveInFlight.current) return;
    stagedFiles.current.delete(id);
    releaseCaptureFile(file);
    setFiles((current) => current.filter((entry) => entry.id !== id));
    setFileError(null);
  };

  const fileFolderError = () => setFileError(gt("Folders cannot be attached to a note."));
  const dropHandlers = () =>
    makeWorkspaceFileDropHandlers({ setDragActive, addFiles, addFolders: fileFolderError });

  const save = async () => {
    if (block !== null || saveInFlight.current || confirmingDiscard.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaveError(null);
    const controller = new AbortController();
    const deadline = setTimeout(
      () => controller.abort(new Error(gt("The server did not answer."))),
      SAVE_TIMEOUT_MS,
    );
    const outcome = await runNoteSave({
      create: buildNoteCreateInput({
        projectId,
        title,
        body,
        repository: repository ?? "",
        labels,
        attachmentIds: summary.attachmentIds,
        attachmentNames: summary.attachmentNames,
      }),
      attempt: attempt.current,
      signal: controller.signal,
      listNotes: async () => {
        const result = await listNotes({ environmentId, input: noteListInput(projectId) });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value.entries
          .filter((entry) => entry.tracker === NOTES_TRACKER)
          .map((entry) => ({
            key: entry.key,
            title: entry.title,
            repository: entry.repository,
          }));
      },
      createNote: async (input) => {
        const result = await createNote({ environmentId, input });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      },
      updateNote: async (key, nextBody) => {
        const result = await updateNote({
          environmentId,
          input: {
            projectId,
            tracker: IssueTrackerKind.make(NOTES_TRACKER),
            host: NOTES_TRACKER,
            scope: NOTES_TRACKER,
            key,
            body: nextBody,
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
    });
    clearTimeout(deadline);
    if (outcome.kind === "failed") {
      saveInFlight.current = false;
      attempt.current = outcome.attempt;
      setSaveError(readableFailure(outcome.error, gt("The note could not be saved.")));
      setSaving(false);
      return;
    }
    refreshIssueLists(environmentId);
    toastManager.add({ type: "success", title: gt("Note saved") });
    closeNoteCapture();
  };

  const requestClose = () => {
    if (saveInFlight.current || confirmingDiscard.current) return;
    if (!hasUnsavedNoteContent({ title, body, labels, fileCount: files.length })) {
      closeNoteCapture();
      return;
    }
    const confirmation = requestConfirmDialog(
      gt("Discard this note?\nWhat you wrote and any attached files will be lost."),
      { variant: "destructive" },
    );
    if (!confirmation) {
      closeNoteCapture();
      return;
    }
    confirmingDiscard.current = true;
    void confirmation.then((confirmed) => {
      confirmingDiscard.current = false;
      if (confirmed) closeNoteCapture();
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : requestClose())}>
      <DialogPopup
        className="max-w-xl"
        initialFocus={() => titleContainer.current?.querySelector("input") ?? true}
      >
        <DialogTitle className="sr-only">
          <T>New note</T>
        </DialogTitle>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            ) {
              return;
            }
            if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) void save();
            } else if (
              event.target instanceof HTMLInputElement &&
              titleContainer.current?.contains(event.target)
            ) {
              event.preventDefault();
            }
          }}
          onPaste={(event) => {
            if (event.defaultPrevented || event.clipboardData.files.length === 0) return;
            event.preventDefault();
            addFiles(Array.from(event.clipboardData.files));
          }}
          onDragEnter={(event) => dropHandlers().onDragEnter(event)}
          onDragOver={(event) => dropHandlers().onDragOver(event)}
          onDragLeave={(event) => dropHandlers().onDragLeave(event)}
          onDrop={(event) => {
            if (!event.defaultPrevented) {
              dropHandlers().onDrop(event);
              return;
            }
            setDragActive(false);
            if (splitTransferredFiles(event.dataTransfer).folders.length > 0) fileFolderError();
          }}
        >
          <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-col">
            <DialogPanel>
              <div
                className={cn(
                  "flex flex-col gap-1 rounded-lg",
                  dragActive && "ring-2 ring-ring ring-inset",
                )}
              >
                <div ref={titleContainer} className="pe-9">
                  <NoteTitleField value={title} onChange={setTitle} autoFocus />
                </div>
                <NoteBodyField value={body} onChange={setBody} onPasteFiles={addFiles} />
                <div className="flex flex-col gap-2 px-3 empty:hidden">
                  <NoteImageStrip
                    items={files.map((file) => ({
                      id: file.id,
                      name: file.name,
                      src: file.previewUrl,
                      status: noteFileStatus(uploads[file.id], environmentId),
                    }))}
                    onRemove={removeFile}
                    onRetry={(id) => {
                      const image = stagedFiles.current.get(id);
                      if (image && !saveInFlight.current) {
                        retryAttachmentUpload({ environmentId, image });
                      }
                    }}
                  />
                  {files.map((file) => {
                    const upload = uploads[file.id];
                    return upload?.status === "failed" ? (
                      <p key={file.id} className="text-xs text-destructive-foreground">
                        {attachmentUploadFailureText(upload, messages)}
                      </p>
                    ) : null;
                  })}
                  {fileError ? (
                    <p role="alert" className="text-xs text-destructive-foreground">
                      {fileError}
                    </p>
                  ) : null}
                  {saveError ? (
                    <Alert variant="error">
                      <AlertDescription>{saveError}</AlertDescription>
                      <AlertAction>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={block !== null}
                          onClick={() => void save()}
                        >
                          <T>Retry</T>
                        </Button>
                      </AlertAction>
                    </Alert>
                  ) : null}
                </div>
              </div>
            </DialogPanel>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 pt-1 pb-3 sm:px-6">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <NoteRepositoryPicker
                  variant="chip"
                  value={repository}
                  options={repositoryOptions}
                  onChange={setRepository}
                />
                <Badge variant="outline" size="control">
                  <T>Today</T>
                </Badge>
                <NoteLabelsPicker
                  variant="icon"
                  value={labels}
                  options={candidates.labels.map((label) => label.name)}
                  onChange={setLabels}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt("Attach files")}
                  onClick={() => fileInput.current?.click()}
                >
                  <PaperclipIcon aria-hidden />
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    addFiles(Array.from(event.currentTarget.files ?? []));
                    event.currentTarget.value = "";
                  }}
                />
              </div>
              <div className="ms-auto flex shrink-0 items-center gap-1.5">
                <Button
                  type="submit"
                  size="sm"
                  disabled={block !== null}
                  aria-keyshortcuts="Meta+Enter Control+Enter"
                >
                  {saving ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      <T>Saving…</T>
                    </>
                  ) : summary.uploading > 0 ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      <T>Uploading…</T>
                    </>
                  ) : (
                    <T>Save</T>
                  )}
                </Button>
                <Kbd aria-hidden>{isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+↵"}</Kbd>
              </div>
            </div>
          </fieldset>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
