import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { issueWriteAccess } from "@t3tools/client-runtime/issue-presentation";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  IssueTrackerKind,
  type EnvironmentId,
  type IssueDetail,
  type IssueRef,
  type ProjectId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon, FileQuestionIcon } from "lucide-react";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import {
  composerFileAttachmentMimeType,
  fileAttachmentStagingLimit,
} from "~/components/chat/composerAttachmentFiles";
import { NOTES_TRACKER, NOTE_MAX_FILES } from "~/components/issue/noteCapture.logic";
import {
  NOTE_ACTION_DEADLINE_MS,
  noteChipRefFromEntry,
  noteStateChoices,
  settleWithin,
  startThreadWithNotes,
} from "~/components/issue/noteSelection.logic";
import { issueStatePresentation } from "~/components/issue/issuePresentation";
import { useNoteTitleText } from "~/components/issue/NoteTitleText";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { PullRequestsUnavailableState } from "~/components/pullRequest/PullRequestsUnavailableState";
import { latestMentionTargetThread } from "~/components/slack/mention/slackMention.logic";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { addComposerDraftNoteContexts, type ComposerFileAttachment } from "~/composerDraftStore";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import {
  awaitAttachmentUploads,
  readAttachmentUpload,
  releaseAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "~/lib/attachmentUploadQueue";
import { resolveThreadActionProjectRef } from "~/lib/chatThreadActions";
import { isUntitledNote } from "~/lib/noteContext";
import { cn, randomUUID } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { readEnvironmentScope } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { createNoteAutosave, type NoteFields, type NotePatch } from "./noteAutosave.logic";
import { useNoteAttachmentUrls } from "./noteAttachmentAsset";
import { NoteBodyField } from "./NoteBodyField";
import { NoteImageStrip, type NoteImageItem } from "./NoteImageStrip";
import { NoteLabelsPicker } from "./NoteLabelsPicker";
import { NoteRepositoryPicker } from "./NoteRepositoryPicker";
import { NoteTitleField } from "./NoteTitleField";

function noteReference(projectId: ProjectId, key: string): IssueRef {
  return {
    projectId,
    tracker: IssueTrackerKind.make(NOTES_TRACKER),
    host: NOTES_TRACKER,
    scope: NOTES_TRACKER,
    key,
  };
}

function noteFields(detail: IssueDetail): NoteFields {
  return {
    title: detail.title,
    body: detail.body,
    repository: detail.repository ?? null,
    labels: detail.labels.map((label) => label.name),
  };
}

function isNotFound(failure: unknown): boolean {
  return (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "IssueOperationError" &&
    "reason" in failure &&
    failure.reason === "not-found"
  );
}

async function settleCommand<A, E>(
  run: (signal: AbortSignal) => Promise<AtomCommandResult<A, E>>,
): Promise<string | null> {
  const controller = new AbortController();
  const settled = await settleWithin(() => run(controller.signal), NOTE_ACTION_DEADLINE_MS);
  if (settled.status === "timed-out") {
    controller.abort();
    return m(msg("The server did not answer."));
  }
  const hint = m(msg("The tracker refused it."));
  if (settled.status === "failed") return readableFailure(settled.error, hint);
  return settled.value._tag === "Success"
    ? null
    : readableFailure(squashAtomCommandFailure(settled.value), hint);
}

export function NoteEditorPane(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly noteKey: string;
  readonly now: Date;
  readonly repositoryOptions: ReadonlyArray<string>;
  readonly labelOptions: ReadonlyArray<string>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const reference = noteReference(props.projectId, props.noteKey);
  const detailQuery = useEnvironmentQuery(
    issueEnvironment.detail({ environmentId: props.environmentId, input: reference }),
  );
  const detail = detailQuery.data;
  if (detail === null) {
    if (isNotFound(detailQuery.failure)) return <NoteGoneState onBack={props.onClose} />;
    if (detailQuery.error !== null && !detailQuery.isPending) {
      return (
        <PullRequestsUnavailableState
          title={gt("Could not load this note")}
          error={detailQuery.error}
          onRetry={detailQuery.refresh}
        />
      );
    }
    return <NoteEditorSkeleton />;
  }
  return (
    <NoteEditor
      environmentId={props.environmentId}
      reference={reference}
      detail={detail}
      detailUpdatedAt={detailQuery.dataUpdatedAt}
      now={props.now}
      repositoryOptions={props.repositoryOptions}
      labelOptions={props.labelOptions}
    />
  );
}

function NoteGoneState({ onBack }: { readonly onBack: () => void }) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <FileQuestionIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>This note is gone</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>It was deleted or moved out of the notes folder.</T>
        </EmptyDescription>
      </EmptyHeader>
      <Button size="sm" variant="outline" onClick={onBack}>
        <T>Back to notes</T>
      </Button>
    </Empty>
  );
}

function NoteEditorSkeleton() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt("Loading note")}
      className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-4 px-6 py-6"
    >
      <Skeleton className="h-6 w-2/3" />
      <div className="flex gap-2">
        <Skeleton className="h-5 w-16" />
        <Skeleton className="h-5 w-28" />
        <Skeleton className="h-5 w-20" />
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </div>
  );
}

interface LocalUpload {
  readonly file: ComposerFileAttachment;
  readonly phase: "uploading" | "failed" | "added";
  /** Set once the server holds the file, which an add may fail after. */
  readonly attachmentId?: string;
  readonly settledAt?: number;
}

interface Settling {
  readonly name: string;
  /** Null while the write runs; then the timestamp of the read it must outlast. */
  readonly settledAt: number | null;
}

function awaitingRead(settledAt: number | null | undefined, detailUpdatedAt: number) {
  return settledAt === null || settledAt === undefined || detailUpdatedAt <= settledAt;
}

function NoteEditor({
  environmentId,
  reference,
  detail,
  detailUpdatedAt,
  now,
  repositoryOptions,
  labelOptions,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: IssueDetail;
  readonly detailUpdatedAt: number;
  readonly now: Date;
  readonly repositoryOptions: ReadonlyArray<string>;
  readonly labelOptions: ReadonlyArray<string>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const sortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const threadContext = useHandleNewThread();
  const serverConfig = useServerConfigs().get(environmentId);
  const canWrite = useAtomValue(issueEnvironment.update.permissionAtom(environmentId));
  const access = issueWriteAccess(detail, canWrite, messages);
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const setStateCommand = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const detailAtom = issueEnvironment.detail({ environmentId, input: reference });
  // A write's own result stays on screen until a read newer than this one arrives.
  const currentReadAt = () => {
    const read = registry.get(detailAtom);
    return read._tag === "Success" ? read.timestamp : detailUpdatedAt;
  };

  const reportLeftEdit = (patch: NotePatch, failure: string) =>
    toastManager.add({
      type: "error",
      title: m(msg("A change to a note was not saved")),
      description: failure,
      actionProps: {
        children: m(msg("Retry")),
        onClick: () =>
          void settleCommand((signal) =>
            update({ environmentId, input: { ...reference, ...patch } }, { signal }),
          ).then((retryFailure) => {
            if (retryFailure === null) refreshIssueLists(environmentId);
            else reportLeftEdit(patch, retryFailure);
          }),
      },
    });

  const [autosave] = useState(() =>
    createNoteAutosave({
      initial: noteFields(detail),
      onLeaveFailure: (patch, error) =>
        reportLeftEdit(
          patch,
          error === undefined
            ? m(msg("The server did not answer."))
            : readableFailure(error, m(msg("The tracker refused it."))),
        ),
      save: async (patch, signal) => {
        const result = await update(
          { environmentId, input: { ...reference, ...patch } },
          { signal },
        );
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        refreshIssueLists(environmentId);
      },
    }),
  );
  const snapshot = useSyncExternalStore(autosave.subscribe, autosave.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the autosave store lives outside React; it takes a newer read of the note only while nothing is unsaved
  useEffect(() => autosave.adopt(noteFields(detail)), [autosave, detail]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the note (another selection, another page) must not drop an edit still waiting on its timer
  useEffect(() => () => autosave.leave(), [autosave]);

  const [stateChange, setStateChange] = useState<Settling | null>(null);
  const [uploads, setUploads] = useState<ReadonlyArray<LocalUpload>>([]);
  const [removals, setRemovals] = useState<ReadonlyArray<Settling>>([]);
  const [starting, setStarting] = useState(false);

  const chip = noteChipRefFromEntry({
    environmentId,
    projectId: reference.projectId,
    tracker: detail.tracker,
    host: reference.host ?? detail.host,
    scope: detail.scope,
    key: detail.key,
    title: detail.title,
  });

  const shownState =
    stateChange !== null && awaitingRead(stateChange.settledAt, detailUpdatedAt)
      ? stateChange.name
      : detail.state.name;
  const reopenName = noteStateChoices(access.states, detail.state).find((choice) => choice.reopen)
    ?.state.name;
  const statePresentation = (name: string) =>
    issueStatePresentation(
      detail.states.find((state) => state.name === name) ??
        (name === detail.state.name ? detail.state : { name, category: "open" }),
      detail.tracker,
    );

  const moveTo = async (name: string) => {
    setStateChange({ name, settledAt: null });
    const failure = await settleCommand((signal) =>
      setStateCommand({ environmentId, input: { ...reference, state: name } }, { signal }),
    );
    if (failure === null) {
      setStateChange({ name, settledAt: currentReadAt() });
      refreshIssueLists(environmentId);
      return;
    }
    setStateChange(null);
    toastManager.add({
      type: "error",
      title: m(msg("The state could not be changed")),
      description: failure,
      actionProps: { children: m(msg("Retry")), onClick: () => void moveTo(name) },
    });
  };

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

  const patchUpload = (id: string, next: Partial<LocalUpload>) =>
    setUploads((current) =>
      current.map((upload) => (upload.file.id === id ? { ...upload, ...next } : upload)),
    );

  const addToNote = async (file: ComposerFileAttachment, attachmentId: string) => {
    const failure = await settleCommand((signal) =>
      update(
        {
          environmentId,
          input: {
            ...reference,
            addAttachmentIds: [attachmentId],
            addAttachmentNames: [file.name],
          },
        },
        { signal },
      ),
    );
    if (failure !== null) {
      patchUpload(file.id, { phase: "failed", attachmentId });
      toastManager.add({
        type: "error",
        title: m(msg("The image could not be added to the note")),
        description: failure,
      });
      return;
    }
    releaseAttachmentUpload(file.id);
    patchUpload(file.id, { phase: "added", settledAt: currentReadAt() });
    refreshIssueLists(environmentId);
  };

  const finishUpload = async (file: ComposerFileAttachment) => {
    await awaitAttachmentUploads([file.id]);
    const upload = readAttachmentUpload(file.id);
    if (upload?.status === "ready" && upload.environmentId === environmentId) {
      await addToNote(file, upload.attachmentId);
      return;
    }
    patchUpload(file.id, { phase: "failed" });
  };

  const addFiles = (incoming: ReadonlyArray<File>) => {
    if (incoming.length === 0) return;
    const held =
      (detail.attachments?.length ?? 0) +
      uploads.filter((upload) => upload.phase !== "added").length;
    const accepted: ComposerFileAttachment[] = [];
    let error: string | null = null;
    for (const file of incoming) {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
        error = gt("This connection cannot upload attachments.");
      } else if (fileLimit === null) {
        error = gt("This server does not support file attachments.");
      } else if (held + accepted.length >= NOTE_MAX_FILES) {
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
    if (error !== null) toastManager.add({ type: "error", title: error });
    if (accepted.length === 0) return;
    setUploads((current) => [
      ...current,
      ...accepted.map((file): LocalUpload => ({ file, phase: "uploading" })),
    ]);
    for (const file of accepted) {
      startAttachmentUpload({ environmentId, image: file });
      void finishUpload(file);
    }
  };

  const retryUpload = (id: string) => {
    const upload = uploads.find((entry) => entry.file.id === id);
    if (upload === undefined || upload.phase !== "failed") return;
    patchUpload(id, { phase: "uploading" });
    if (upload.attachmentId !== undefined) {
      void addToNote(upload.file, upload.attachmentId);
      return;
    }
    retryAttachmentUpload({ environmentId, image: upload.file });
    void finishUpload(upload.file);
  };

  const removeFile = async (name: string) => {
    setRemovals((current) => [...current, { name, settledAt: null }]);
    const failure = await settleCommand((signal) =>
      update({ environmentId, input: { ...reference, removeAttachmentNames: [name] } }, { signal }),
    );
    if (failure === null) {
      const settledAt = currentReadAt();
      setRemovals((current) =>
        current.map((entry) =>
          entry.name === name && entry.settledAt === null ? { name, settledAt } : entry,
        ),
      );
      refreshIssueLists(environmentId);
      return;
    }
    setRemovals((current) =>
      current.filter((entry) => !(entry.name === name && entry.settledAt === null)),
    );
    toastManager.add({
      type: "error",
      title: m(msg("The image could not be removed")),
      description: failure,
      actionProps: { children: m(msg("Retry")), onClick: () => void removeFile(name) },
    });
  };

  const files = (detail.attachments ?? []).filter(
    (file) =>
      !removals.some(
        (entry) => entry.name === file.name && awaitingRead(entry.settledAt, detailUpdatedAt),
      ),
  );
  const urls = useNoteAttachmentUrls(environmentId, reference, files);
  const images: ReadonlyArray<NoteImageItem> = [
    ...files.map((file, index): NoteImageItem => ({
      id: `saved:${file.name}`,
      name: file.name,
      src: urls[index] ?? null,
      status: "ready",
    })),
    ...uploads
      .filter(
        (upload) => upload.phase !== "added" || awaitingRead(upload.settledAt, detailUpdatedAt),
      )
      .map((upload): NoteImageItem => ({
        id: `local:${upload.file.id}`,
        name: upload.file.name,
        src: null,
        status: upload.phase === "failed" ? "failed" : "uploading",
      })),
  ];

  const onRemoveImage = (id: string) => {
    if (id.startsWith("saved:")) {
      void removeFile(id.slice("saved:".length));
      return;
    }
    const localId = id.slice("local:".length);
    releaseAttachmentUpload(localId);
    setUploads((current) => current.filter((upload) => upload.file.id !== localId));
  };

  const attachToThread = () => {
    if (chip === null) return;
    autosave.flush();
    const thread = latestMentionTargetThread(
      registry.get(environmentThreadShells.visibleThreadShellsAtom),
      environmentId,
      sortOrder,
      new Date().toISOString(),
    );
    if (thread === null) {
      toastManager.add({
        type: "warning",
        title: gt("No thread to attach to in this environment"),
      });
      return;
    }
    const target = scopeThreadRef(thread.environmentId, thread.id);
    addComposerDraftNoteContexts(target, [chip]);
    const toastId = toastManager.add({
      id: `note-attach:${target.environmentId}:${target.threadId}`,
      type: "success",
      title: gt("Added to composer in {thread}", { thread: thread.title }),
      data: { actionVariant: "outline" },
      actionProps: {
        children: gt("Open thread"),
        onClick: () => {
          toastManager.close(toastId);
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
          });
        },
      },
    });
  };

  const startThread = async () => {
    if (chip === null || starting) return;
    autosave.flush();
    setStarting(true);
    const outcome = await startThreadWithNotes({
      notes: [chip],
      projectRef: resolveThreadActionProjectRef({
        ...threadContext,
        activeThread: threadContext.activeThread ?? undefined,
      }),
      newThread: (projectRef, options) => threadContext.handleNewThread(projectRef, options),
      addNotes: (draftId, notes) => addComposerDraftNoteContexts(draftId, notes),
    });
    setStarting(false);
    if (outcome.status === "started") return;
    toastManager.add({
      type: "error",
      title: m(msg("Could not start a thread")),
      description:
        outcome.status === "failed"
          ? readableFailure(outcome.error, m(msg("The request failed.")))
          : outcome.status === "timed-out"
            ? m(msg("The server did not answer."))
            : m(msg("Pick a project first.")),
      actionProps: { children: m(msg("Retry")), onClick: () => void startThread() },
    });
  };

  const noteTitleText = useNoteTitleText();
  const showsGeneratedTitle =
    isUntitledNote(detail.title, detail.key) &&
    (snapshot.draft.title === detail.title || snapshot.draft.title.trim() === "");
  const editedLabel = formatRelativeTimeLabel(detail.updatedAt, now.getTime(), messages);
  const statusLabel =
    snapshot.status === "saving"
      ? gt("Saving…")
      : snapshot.status === "failed"
        ? gt("Not saved")
        : gt("Saved");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <article
          aria-label={noteTitleText(snapshot.draft.title.trim() || detail.title, detail.key)}
          className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-3 px-6 py-6"
        >
          <fieldset
            disabled={!access.edit}
            className="flex min-w-0 flex-col gap-2"
            onBlur={(event) => {
              if (event.target.matches("input[data-slot=input], textarea")) autosave.flush();
            }}
          >
            <NoteTitleField
              value={showsGeneratedTitle ? "" : snapshot.draft.title}
              untitled={showsGeneratedTitle}
              invalid={snapshot.titleInvalid && !showsGeneratedTitle}
              onChange={(title) => autosave.edit({ title })}
              onSubmit={autosave.flush}
            />
            <div className="flex min-w-0 flex-wrap items-center gap-1 px-1.5">
              <Select
                value={shownState}
                disabled={access.states.length === 0 || stateChange?.settledAt === null}
                onValueChange={(name) => {
                  if (typeof name === "string" && name !== shownState) void moveTo(name);
                }}
              >
                <SelectTrigger
                  size="xs"
                  variant="ghost"
                  aria-label={gt("State: {state}", { state: shownState })}
                >
                  <SelectValue>
                    {(value: string) => {
                      const presentation = statePresentation(value);
                      return (
                        <span className="inline-flex items-center gap-1.5">
                          <presentation.Icon
                            aria-hidden
                            className={cn("size-3.5", presentation.toneClassName)}
                          />
                          {value}
                        </span>
                      );
                    }}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false} matchTriggerWidth={false}>
                  {detail.states.map((state) => {
                    const presentation = issueStatePresentation(state, detail.tracker);
                    return (
                      <SelectItem key={state.name} hideIndicator value={state.name}>
                        <span className="inline-flex items-center gap-1.5">
                          <presentation.Icon
                            aria-hidden
                            className={cn("size-3.5", presentation.toneClassName)}
                          />
                          {state.name === reopenName ? gt("Reopen") : state.name}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
              <NoteRepositoryPicker
                variant="inline"
                value={snapshot.draft.repository}
                options={repositoryOptions}
                onChange={(repository) => autosave.edit({ repository }, { immediate: true })}
              />
              <NoteLabelsPicker
                variant="inline"
                value={snapshot.draft.labels}
                options={labelOptions}
                onChange={(labels) => autosave.edit({ labels }, { immediate: true })}
              />
              <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                {editedLabel === "" ? null : (
                  <>
                    <span>{gt("Edited {time}", { time: editedLabel })}</span>
                    <span aria-hidden>·</span>
                  </>
                )}
                {snapshot.failure === null ? (
                  <span role="status">{statusLabel}</span>
                ) : (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          role="status"
                          className="inline-flex items-center gap-1 text-destructive-foreground"
                        />
                      }
                    >
                      <CircleAlertIcon aria-hidden className="size-3" />
                      {statusLabel}
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {snapshot.failure === "timed-out"
                        ? gt("The server did not answer.")
                        : gt(
                            "The last change was not saved. Check that the notes folder can be written, then try again.",
                          )}
                    </TooltipPopup>
                  </Tooltip>
                )}
                {snapshot.status === "failed" ? (
                  <Button size="xs" variant="outline" onClick={autosave.flush}>
                    <T>Retry</T>
                  </Button>
                ) : null}
              </span>
            </div>
            <NoteBodyField
              value={snapshot.draft.body}
              onChange={(body) => autosave.edit({ body })}
              onPasteFiles={addFiles}
            />
          </fieldset>
          <div className="flex flex-col gap-1.5 px-3">
            <NoteImageStrip items={images} onRemove={onRemoveImage} onRetry={retryUpload} />
            <p className="text-xs text-muted-foreground">
              <T>Paste or drop images</T>
            </p>
          </div>
        </article>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-6 py-3">
        <Button size="sm" variant="outline" disabled={chip === null} onClick={attachToThread}>
          <T>Attach to current thread</T>
        </Button>
        <Button size="sm" disabled={chip === null || starting} onClick={() => void startThread()}>
          <T>Start thread</T>
        </Button>
      </div>
    </div>
  );
}
