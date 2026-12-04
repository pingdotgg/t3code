import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type EnvironmentId,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import { msg, useGT } from "gt-react";
import { PaperclipIcon, RotateCwIcon, XIcon } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef } from "react";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { m } from "~/i18n/messages";
import {
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import { randomUUID } from "~/lib/utils";
import {
  changeQuestionAttachmentPreparation,
  countQuestionAttachments,
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import type { PendingUserInput } from "../../session-logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ComposerAttachButton, ComposerAttachInput } from "./ComposerAttachmentStrip";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
} from "./composerAttachmentFiles";
import { usePendingUserInputDraft } from "./usePendingThreadRequests";

const EMPTY_IMAGES: ReadonlyArray<ComposerImageAttachment> = [];
const EMPTY_FILES: ReadonlyArray<ComposerFileAttachment> = [];

async function prepareAndStageQuestionImages(input: {
  readonly acceptedImages: ReadonlyArray<File>;
  readonly target: DraftId;
  readonly threadId: ThreadId;
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
}) {
  const { acceptedImages, target, threadId, setThreadError } = input;
  const preparedImages: ComposerImageAttachment[] = [];
  let imageError: string | null = null;
  try {
    for (const file of acceptedImages) {
      const result = await prepareImageForAttachment(
        file,
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      ).catch(() => ({ ok: false, reason: "unreadable" }) as const);
      if (!result.ok) {
        imageError =
          result.reason === "unreadable"
            ? m(msg`'${{ name: file.name }}' could not be read as an image.`)
            : m(msg`'${{ name: file.name }}' is too large to attach, even after compression.`);
        continue;
      }
      await readComposerImageBytes(result.file);
      preparedImages.push({
        type: "image",
        id: randomUUID(),
        name: result.file.name || "image",
        mimeType: result.file.type,
        sizeBytes: result.file.size,
        previewUrl: URL.createObjectURL(result.file),
        file: result.file,
      });
    }
    if (target in useQuestionAttachmentPreparation.getState().counts) {
      if (preparedImages.length > 0) {
        useComposerDraftStore.getState().addImages(target, preparedImages);
      }
      if (imageError !== null) {
        setThreadError(threadId, imageError);
      }
    } else {
      for (const image of preparedImages) {
        if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
      }
    }
  } finally {
    changeQuestionAttachmentPreparation(target, -acceptedImages.length);
  }
}

/** Owns the answer drafts subscription so typing an answer does not re-render the chat view. */
export const ThreadQuestionCard = memo(function ThreadQuestionCard(props: {
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  supportsQuestionAttachments: boolean;
  maxFileAttachmentBytes: number | null;
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  respondingRequestIds: RuntimeRequestId[];
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onChangeCustomAnswer: (questionId: string, value: string) => void;
  onAdvance: () => void;
  onPrevious: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  submitOnKeyDown: (event: KeyboardEvent) => boolean;
}) {
  const gt = useGT();
  const { pendingUserInputs, isResponding, respondingRequestIds } = props;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const { activePendingDraftAnswers, activePendingQuestionIndex, activePendingProgress } =
    usePendingUserInputDraft({
      environmentId: props.environmentId,
      activeThreadId: props.activeThreadId,
      activePendingUserInput,
      supportsQuestionAttachments: props.supportsQuestionAttachments,
    });

  const activeQuestion = activePendingProgress?.activeQuestion ?? null;
  const canRespond = activePendingUserInput?.responseCapability !== "not_resumable";
  const canAttachToQuestion = Boolean(
    props.supportsQuestionAttachments &&
    props.activeThreadId &&
    activePendingUserInput &&
    activeQuestion &&
    activeQuestion.allowCustomAnswer !== false &&
    canRespond &&
    !props.disabled,
  );
  const questionAttachmentTarget =
    canAttachToQuestion && props.activeThreadId && activePendingUserInput && activeQuestion
      ? questionAttachmentDraftId(
          props.environmentId,
          props.activeThreadId,
          activePendingUserInput.requestId,
          activeQuestion.id,
        )
      : null;

  const questionDraft = useComposerDraftStore((state) =>
    questionAttachmentTarget ? state.draftsByThreadKey[questionAttachmentTarget] : undefined,
  );
  const questionImages = questionDraft?.images ?? EMPTY_IMAGES;
  const questionFiles = questionDraft?.files ?? EMPTY_FILES;
  const preparingCount = useQuestionAttachmentPreparation((state) =>
    questionAttachmentTarget ? (state.counts[questionAttachmentTarget] ?? 0) : 0,
  );
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const attachInputRef = useRef<HTMLInputElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the open question's attachment draft in the module tracker before async SnapShot captures read it
  useLayoutEffect(() => {
    if (
      !questionAttachmentTarget ||
      !props.activeThreadId ||
      !activePendingUserInput ||
      isResponding
    ) {
      return;
    }
    return trackOpenQuestionAttachmentDraft(props.threadRef, {
      draftId: questionAttachmentTarget,
      requestKeys: activePendingUserInput.questions.map((question) =>
        questionAttachmentDraftId(
          props.environmentId,
          props.activeThreadId!,
          activePendingUserInput.requestId,
          question.id,
        ),
      ),
    });
  }, [
    activePendingUserInput,
    isResponding,
    props.activeThreadId,
    props.environmentId,
    props.threadRef,
    questionAttachmentTarget,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts background uploads for attachments staged on the open question draft
  useEffect(() => {
    if (!questionAttachmentTarget || !canAttachToQuestion) return;
    const uploadableFiles =
      props.maxFileAttachmentBytes === null
        ? []
        : questionFiles.filter((file) => file.sizeBytes <= props.maxFileAttachmentBytes!);
    for (const attachment of [...questionImages, ...uploadableFiles]) {
      startAttachmentUpload({
        environmentId: props.environmentId,
        image: attachment,
        draftTarget: questionAttachmentTarget,
      });
    }
  }, [
    canAttachToQuestion,
    props.environmentId,
    props.maxFileAttachmentBytes,
    questionAttachmentTarget,
    questionFiles,
    questionImages,
  ]);

  const addQuestionFiles = (rawFiles: File[]) => {
    if (
      rawFiles.length === 0 ||
      !questionAttachmentTarget ||
      !props.activeThreadId ||
      !activePendingUserInput ||
      !canAttachToQuestion ||
      isResponding
    ) {
      return;
    }
    const threadId = props.activeThreadId;
    const target = questionAttachmentTarget;
    const requestKeys = activePendingUserInput.questions.map((question) =>
      questionAttachmentDraftId(
        props.environmentId,
        threadId,
        activePendingUserInput.requestId,
        question.id,
      ),
    );
    let reserved = countQuestionAttachments(requestKeys);
    let error: string | null = null;
    const acceptedImages: File[] = [];
    const acceptedFiles: ComposerFileAttachment[] = [];

    for (const rawFile of rawFiles) {
      const file = normalizeComposerImageFileMimeType(rawFile);
      if (reserved >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        error = m(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
        );
        break;
      }
      const kind = classifyComposerAttachmentFile(file);
      if (kind === "unsupported-image") {
        error = m(
          msg`'${{ name: file.name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
        );
        continue;
      }
      if (kind === "image") {
        acceptedImages.push(file);
        reserved += 1;
        continue;
      }
      if (props.maxFileAttachmentBytes === null) {
        error = m(msg("This server does not support file attachments."));
        continue;
      }
      if (file.size <= 0) {
        error = m(msg`'${{ name: file.name }}' is empty or could not be read.`);
        continue;
      }
      if (file.size > props.maxFileAttachmentBytes) {
        error = fileAttachmentTooLargeMessage(file.name, props.maxFileAttachmentBytes, m);
        continue;
      }
      const mimeType = composerFileAttachmentMimeType(file);
      const attachmentFile =
        file.type === mimeType
          ? file
          : new File([file], file.name, { type: mimeType, lastModified: file.lastModified });
      acceptedFiles.push({
        type: "file",
        id: randomUUID(),
        name: attachmentFile.name || "file",
        mimeType,
        sizeBytes: attachmentFile.size,
        file: attachmentFile,
      });
      reserved += 1;
    }

    if (error !== null) {
      props.setThreadError(threadId, error);
    }
    if (acceptedFiles.length > 0) {
      useComposerDraftStore.getState().addFiles(target, acceptedFiles);
    }
    if (acceptedImages.length === 0) return;

    changeQuestionAttachmentPreparation(target, acceptedImages.length);
    void prepareAndStageQuestionImages({
      acceptedImages,
      target,
      threadId,
      setThreadError: props.setThreadError,
    });
  };

  const removeQuestionImage = (imageId: string) => {
    if (!questionAttachmentTarget) return;
    const image = questionImages.find((entry) => entry.id === imageId);
    if (image) {
      releaseDraftAttachments([image]);
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
    useComposerDraftStore.getState().removeImage(questionAttachmentTarget, imageId);
  };

  const removeQuestionFile = (fileId: string) => {
    if (!questionAttachmentTarget) return;
    const file = questionFiles.find((entry) => entry.id === fileId);
    if (file) releaseDraftAttachments([file]);
    useComposerDraftStore.getState().removeFile(questionAttachmentTarget, fileId);
  };

  const attachmentsStrip =
    questionAttachmentTarget &&
    (questionImages.length > 0 || questionFiles.length > 0 || preparingCount > 0) ? (
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5" data-question-attachments="true">
        {questionImages.map((image) => {
          const upload = uploadsByImageId[image.id];
          const isFailed = upload?.status === "failed";
          const isUploading = !upload || upload.status === "uploading";
          return (
            <div
              key={image.id}
              className="flex items-center gap-1.5 rounded-md border border-border bg-background/80 p-1 pe-1.5 text-xs"
            >
              <img
                src={image.previewUrl}
                alt={image.name}
                className="size-6 rounded object-cover"
              />
              <span className="max-w-32 truncate text-foreground">{image.name}</span>
              {isUploading ? <Spinner className="size-3" /> : null}
              {isFailed ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-tiny"
                  aria-label={gt`Retry upload for ${{ name: image.name }}`}
                  onClick={() =>
                    retryAttachmentUpload({
                      environmentId: props.environmentId,
                      image,
                      draftTarget: questionAttachmentTarget,
                    })
                  }
                >
                  <RotateCwIcon />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-tiny"
                disabled={isResponding}
                aria-label={gt`Remove ${{ name: image.name }}`}
                onClick={() => removeQuestionImage(image.id)}
              >
                <XIcon />
              </Button>
            </div>
          );
        })}
        {questionFiles.map((file) => {
          const upload = uploadsByImageId[file.id];
          const isFailed = upload?.status === "failed";
          const isUploading = !upload || upload.status === "uploading";
          return (
            <div
              key={file.id}
              className="flex items-center gap-1.5 rounded-md border border-border bg-background/80 px-2 py-1 text-xs"
            >
              <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" />
              <span className="max-w-36 truncate text-foreground">{file.name}</span>
              {isUploading ? <Spinner className="size-3" /> : null}
              {isFailed ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-tiny"
                  aria-label={gt`Retry upload for ${{ name: file.name }}`}
                  onClick={() =>
                    retryAttachmentUpload({
                      environmentId: props.environmentId,
                      image: file,
                      draftTarget: questionAttachmentTarget,
                    })
                  }
                >
                  <RotateCwIcon />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-tiny"
                disabled={isResponding}
                aria-label={gt`Remove ${{ name: file.name }}`}
                onClick={() => removeQuestionFile(file.id)}
              >
                <XIcon />
              </Button>
            </div>
          );
        })}
        {preparingCount > 0 ? <Spinner className="size-3.5" /> : null}
      </div>
    ) : null;

  const attachAction =
    canAttachToQuestion && !isResponding ? (
      <ComposerAttachButton onOpenPicker={() => attachInputRef.current?.click()} />
    ) : null;

  return (
    <div className="chat-content-lane mb-3">
      {canAttachToQuestion ? (
        <ComposerAttachInput ref={attachInputRef} onPickFiles={addQuestionFiles} />
      ) : null}
      <ComposerBanner.Root detached data-thread-question-card="true" variant="info">
        <ComposerPendingUserInputPanel
          pendingUserInputs={pendingUserInputs}
          cwd={props.cwd}
          threadRef={props.threadRef}
          disabled={props.disabled}
          respondingRequestIds={
            isResponding && activePendingUserInput
              ? [...respondingRequestIds, activePendingUserInput.requestId]
              : respondingRequestIds
          }
          answers={activePendingDraftAnswers}
          questionIndex={activePendingQuestionIndex}
          onToggleOption={props.onToggleOption}
          onChangeCustomAnswer={props.onChangeCustomAnswer}
          onAdvance={props.onAdvance}
          onPrevious={props.onPrevious}
          onDismiss={props.onDismiss}
          submitOnKeyDown={props.submitOnKeyDown}
          attachAction={attachAction}
          attachmentsStrip={attachmentsStrip}
          onPasteFiles={canAttachToQuestion ? addQuestionFiles : undefined}
        />
      </ComposerBanner.Root>
    </div>
  );
});
