import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
} from "@t3tools/client-runtime/state/attachments";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  IssueTrackerKind,
  type EnvironmentId,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FileIcon, ImageIcon, XIcon } from "lucide-react";
import { useId, useRef, useState, type ClipboardEvent } from "react";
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
import { randomUUID } from "~/lib/utils";
import type { ComposerFileAttachment } from "~/composerDraftStore";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { issueEnvironment, refreshIssueLists, useIssueFilterCandidates } from "~/state/issues";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import {
  composerFileAttachmentMimeType,
  fileAttachmentStagingLimit,
} from "../chat/composerAttachmentFiles";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSearchInput,
  MenuTrigger,
  MenuCheckboxItem,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { issueFilterLabelChoices } from "./IssueListFilterPickers.logic";
import {
  NOTES_TRACKER,
  NOTE_BODY_MAX,
  NOTE_MAX_FILES,
  NOTE_TITLE_MAX,
  addNoteLabel,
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

/** A dropped connection may never answer a create; past this the save fails and offers Retry. */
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
  const [setup] = useState(() => {
    const currentProject = projects.find(
      (project) =>
        project.environmentId === currentEnvironmentId && project.id === currentProjectId,
    );
    return {
      resolution: resolveNoteCaptureTarget({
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
      }),
      repository: defaultNoteRepository(
        currentProject?.repositoryIdentity as RepositoryIdentity | null | undefined,
      ),
    };
  });

  if (setup.resolution.status === "ready") {
    return (
      <NoteCaptureForm target={setup.resolution.target} initialRepository={setup.repository} />
    );
  }
  const unavailableId = setup.resolution.environmentId;
  return (
    <NoteCaptureUnavailable
      environmentLabel={
        environments.find((environment) => environment.environmentId === unavailableId)?.label ??
        null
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

function NoteCaptureForm({
  target,
  initialRepository,
}: {
  target: NoteCaptureTarget;
  initialRepository: string;
}) {
  const gt = useGT();
  const id = useId();
  const { environmentId, projectId } = target;
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [repository, setRepository] = useState(initialRepository);
  const [labels, setLabels] = useState<ReadonlyArray<string>>([]);
  const [files, setFiles] = useState<ReadonlyArray<ComposerFileAttachment>>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const attempt = useRef<NoteSaveAttempt | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const serverConfig = useServerConfigs().get(environmentId);
  const createNote = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const updateNote = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const listNotes = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });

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
    if (saving || incoming.length === 0) return;
    const accepted: ComposerFileAttachment[] = [];
    let error: string | null = null;
    for (const file of incoming) {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
        error = gt("This connection cannot upload attachments.");
      } else if (fileLimit === null) {
        error = gt("This server does not support file attachments.");
      } else if (files.length + accepted.length >= NOTE_MAX_FILES) {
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
    for (const image of accepted) startAttachmentUpload({ environmentId, image });
  };

  const removeFile = (file: ComposerFileAttachment) => {
    releaseAttachmentUpload(file.id);
    setFiles((current) => current.filter((entry) => entry.id !== file.id));
    setFileError(null);
  };

  const dropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive,
    addFiles,
    addFolders: () => setFileError(gt("Folders cannot be attached to a note.")),
  });

  const onPaste = (event: ClipboardEvent) => {
    const pasted = Array.from(event.clipboardData.files);
    if (pasted.length === 0) return;
    event.preventDefault();
    addFiles(pasted);
  };

  const save = async () => {
    if (block !== null) return;
    setSaving(true);
    setSaveError(null);
    const outcome = await runNoteSave({
      create: buildNoteCreateInput({
        projectId,
        title,
        body,
        repository,
        labels,
        attachmentIds: summary.attachmentIds,
        attachmentNames: summary.attachmentNames,
      }),
      attempt: attempt.current,
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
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
    if (outcome.kind === "failed") {
      attempt.current = outcome.attempt;
      setSaveError(readableFailure(outcome.error, gt("The note could not be saved.")));
      setSaving(false);
      return;
    }
    for (const file of files) releaseAttachmentUpload(file.id);
    refreshIssueLists(environmentId);
    toastManager.add({ type: "success", title: gt("Note saved") });
    closeNoteCapture();
  };

  const requestClose = () => {
    if (saving) return;
    const discard = () => {
      for (const file of files) releaseAttachmentUpload(file.id);
      closeNoteCapture();
    };
    if (!hasUnsavedNoteContent({ title, body, labels, fileCount: files.length })) {
      discard();
      return;
    }
    const confirmation = requestConfirmDialog(
      gt("Discard this note?\nWhat you wrote and any attached files will be lost."),
      { variant: "destructive" },
    );
    if (!confirmation) {
      discard();
      return;
    }
    void confirmation.then((confirmed) => {
      if (confirmed) discard();
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : requestClose())}>
      <DialogPopup className="max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) void save();
            }
          }}
          onPaste={onPaste}
          onDragEnter={dropHandlers.onDragEnter}
          onDragOver={dropHandlers.onDragOver}
          onDragLeave={dropHandlers.onDragLeave}
          onDrop={dropHandlers.onDrop}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New note</T>
            </DialogTitle>
            <DialogDescription>
              <T>Capture it now; start a thread from it later.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-title`}>
                  <T>Title</T>
                </Label>
                <Input
                  id={`${id}-title`}
                  autoFocus
                  value={title}
                  readOnly={saving}
                  maxLength={NOTE_TITLE_MAX}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-body`}>
                  <T>Note</T>
                </Label>
                <Textarea
                  id={`${id}-body`}
                  rows={6}
                  value={body}
                  readOnly={saving}
                  maxLength={NOTE_BODY_MAX}
                  placeholder={gt("Markdown. Paste or drop images and files to attach them.")}
                  onChange={(event) => setBody(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-repository`}>
                  <T>Repository</T>
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id={`${id}-repository`}
                    value={repository}
                    readOnly={saving}
                    placeholder={gt("owner/name (optional)")}
                    onChange={(event) => setRepository(event.target.value)}
                  />
                  {repository.length > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={gt("Clear repository")}
                      disabled={saving}
                      onClick={() => setRepository("")}
                    >
                      <XIcon aria-hidden />
                    </Button>
                  ) : null}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {labels.map((label) => (
                  <Badge key={label} variant="outline" size="lg">
                    {label}
                    <button
                      type="button"
                      className="inline-flex cursor-pointer items-center"
                      aria-label={gt("Remove label {name}", { name: label })}
                      disabled={saving}
                      onClick={() =>
                        setLabels((current) => current.filter((name) => name !== label))
                      }
                    >
                      <XIcon aria-hidden />
                    </button>
                  </Badge>
                ))}
                <Menu>
                  <MenuTrigger
                    render={<Button type="button" variant="outline" size="xs" disabled={saving} />}
                  >
                    <T>Labels</T>
                  </MenuTrigger>
                  <MenuPopup align="start">
                    <NoteLabelChoices
                      environmentId={environmentId}
                      projectId={projectId}
                      value={labels}
                      onChange={setLabels}
                    />
                  </MenuPopup>
                </Menu>
              </div>
              <div
                className={
                  dragActive
                    ? "flex flex-col gap-2 rounded-lg border border-dashed border-ring p-3"
                    : "flex flex-col gap-2 rounded-lg border border-dashed border-border p-3"
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground text-xs">
                    <T>Paste or drop images and files here.</T>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={saving}
                    onClick={() => fileInput.current?.click()}
                  >
                    <T>Add files</T>
                  </Button>
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    onChange={(event) => {
                      addFiles(Array.from(event.target.files ?? []));
                      event.target.value = "";
                    }}
                  />
                </div>
                {files.map((file) => {
                  const upload = uploads[file.id];
                  const status = noteFileStatus(upload, environmentId);
                  const Icon = file.mimeType.startsWith("image/") ? ImageIcon : FileIcon;
                  return (
                    <div key={file.id} className="flex items-center gap-2 text-sm">
                      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      <span className="shrink-0 text-muted-foreground text-xs">
                        {formatAttachmentSize(file.sizeBytes, m)}
                      </span>
                      {status === "uploading" ? (
                        <span className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
                          <Spinner size="xs" aria-hidden />
                          {upload?.status === "uploading"
                            ? `${Math.round(upload.progress * 100)}%`
                            : null}
                        </span>
                      ) : null}
                      {status === "failed" && upload?.status === "failed" ? (
                        <>
                          <span className="min-w-0 truncate text-destructive-foreground text-xs">
                            {attachmentUploadFailureText(upload, m)}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={saving}
                            onClick={() => retryAttachmentUpload({ environmentId, image: file })}
                          >
                            <T>Retry</T>
                          </Button>
                        </>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={gt("Remove {name}", { name: file.name })}
                        disabled={saving}
                        onClick={() => removeFile(file)}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    </div>
                  );
                })}
                {fileError ? (
                  <p className="text-destructive-foreground text-xs">{fileError}</p>
                ) : null}
              </div>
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
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={requestClose}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={block !== null}>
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
                <T>Save note</T>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function NoteLabelChoices(props: {
  environmentId: EnvironmentId;
  projectId: NoteCaptureTarget["projectId"];
  value: ReadonlyArray<string>;
  onChange: (value: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const known = useIssueFilterCandidates([
    {
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        tracker: IssueTrackerKind.make(NOTES_TRACKER),
        host: NOTES_TRACKER,
        scope: NOTES_TRACKER,
      },
    },
  ]);
  const visible = issueFilterLabelChoices(known.labels, props.value, query);
  const typed = query.trim();
  const canAdd =
    typed.length > 0 &&
    ![...visible.map((label) => label.name), ...props.value].some(
      (name) => name.toLowerCase() === typed.toLowerCase(),
    );
  return (
    <>
      <MenuSearchInput
        autoFocus
        busy={known.isPending}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt("Search or add a label")}
        aria-label={gt("Search or add a label")}
      />
      {canAdd ? (
        <MenuItem
          onClick={() => {
            props.onChange(addNoteLabel(props.value, typed));
            setQuery("");
          }}
        >
          {gt("Add ''{name}''", { name: typed })}
        </MenuItem>
      ) : null}
      {visible.map((label) => (
        <MenuCheckboxItem
          key={label.name}
          checked={props.value.includes(label.name)}
          onCheckedChange={(next) =>
            props.onChange(
              next
                ? addNoteLabel(props.value, label.name)
                : props.value.filter((name) => name !== label.name),
            )
          }
        >
          <span className="min-w-0 flex-1 truncate">{label.name}</span>
        </MenuCheckboxItem>
      ))}
    </>
  );
}
