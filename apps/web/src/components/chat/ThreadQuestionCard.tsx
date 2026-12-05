import { questionAllowsCustomAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  type EnvironmentId,
  type ModelSelection,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PaperclipIcon, RotateCwIcon, XIcon } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useState } from "react";
import { cn } from "~/lib/utils";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import {
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import type { PendingUserInput } from "../../session-logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import {
  QuestionAnswerInlineComposer,
  type QuestionAnswerInlineEditorContext,
} from "./QuestionAnswerInlineComposer";
import { usePendingUserInputDraft } from "./usePendingThreadRequests";

const EMPTY_IMAGES: ReadonlyArray<ComposerImageAttachment> = [];
const EMPTY_FILES: ReadonlyArray<ComposerFileAttachment> = [];

/** Owns the answer drafts subscription so typing an answer does not re-render the chat view. */
export const ThreadQuestionCard = memo(function ThreadQuestionCard(props: {
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  supportsQuestionAttachments: boolean;
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  respondingRequestIds: RuntimeRequestId[];
  hasQueuedTurnsBelow?: boolean;
  editorContext: QuestionAnswerInlineEditorContext;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onSelectCustomAnswer: (questionId: string) => void;
  onChangeCustomAnswer: (questionId: string, value: string) => void;
  onAdvance: (options?: { readonly modelSelection?: ModelSelection | null | undefined }) => void;
  onPrevious: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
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
  const canUseCustomAnswer = Boolean(
    props.activeThreadId &&
    activePendingUserInput &&
    activeQuestion &&
    questionAllowsCustomAnswer(activeQuestion) &&
    canRespond &&
    !props.disabled,
  );
  const questionDraftTarget =
    props.activeThreadId &&
    activePendingUserInput &&
    activeQuestion &&
    canRespond &&
    !props.disabled
      ? questionAttachmentDraftId(
          props.environmentId,
          props.activeThreadId,
          activePendingUserInput.requestId,
          activeQuestion.id,
        )
      : null;
  const questionRequestKeys =
    props.activeThreadId && activePendingUserInput
      ? activePendingUserInput.questions.map((question) =>
          questionAttachmentDraftId(
            props.environmentId,
            props.activeThreadId!,
            activePendingUserInput.requestId,
            question.id,
          ),
        )
      : [];

  const questionImages = useComposerDraftStore((state) =>
    questionDraftTarget
      ? (state.draftsByThreadKey[questionDraftTarget]?.images ?? EMPTY_IMAGES)
      : EMPTY_IMAGES,
  );
  const questionFiles = useComposerDraftStore((state) =>
    questionDraftTarget
      ? (state.draftsByThreadKey[questionDraftTarget]?.files ?? EMPTY_FILES)
      : EMPTY_FILES,
  );
  const preparingCount = useQuestionAttachmentPreparation((state) =>
    questionDraftTarget ? (state.counts[questionDraftTarget] ?? 0) : 0,
  );
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);

  const [expandedCustomQuestionKey, setExpandedCustomQuestionKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly nonce: number;
  } | null>(null);
  const [explicitModelPick, setExplicitModelPick] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly selection: ModelSelection;
  } | null>(null);

  const activeQuestionKey =
    activePendingUserInput && activeQuestion
      ? `${activePendingUserInput.requestId}:${activeQuestion.id}`
      : null;
  const autoFocusNonce =
    activePendingUserInput && focusRequest?.requestId === activePendingUserInput.requestId
      ? focusRequest.nonce
      : 0;
  const requestModelSelection =
    activePendingUserInput && explicitModelPick?.requestId === activePendingUserInput.requestId
      ? explicitModelPick.selection
      : null;

  const requestInlineFocus = () => {
    if (!activePendingUserInput) return;
    const requestId = activePendingUserInput.requestId;
    setFocusRequest((existing) => ({
      requestId,
      nonce: existing?.requestId === requestId ? existing.nonce + 1 : 1,
    }));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the open question's attachment draft in the module tracker before async SnapShot captures read it
  useLayoutEffect(() => {
    if (
      !props.supportsQuestionAttachments ||
      !questionDraftTarget ||
      !props.activeThreadId ||
      !activePendingUserInput ||
      isResponding
    ) {
      return;
    }
    return trackOpenQuestionAttachmentDraft(props.threadRef, {
      draftId: questionDraftTarget,
      requestKeys: questionRequestKeys,
    });
  }, [
    activePendingUserInput,
    isResponding,
    props.activeThreadId,
    props.supportsQuestionAttachments,
    props.threadRef,
    questionDraftTarget,
    questionRequestKeys,
  ]);

  const isCustomAnswerOpen = Boolean(
    canUseCustomAnswer &&
    activeQuestion &&
    activePendingProgress &&
    (activeQuestion.options.length === 0 ||
      expandedCustomQuestionKey === activeQuestionKey ||
      activePendingProgress.usingCustomAnswer),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- uploads attachments staged on the open question draft (e.g. SnapShot) even while the inline composer is closed
  useEffect(() => {
    if (
      isCustomAnswerOpen ||
      !questionDraftTarget ||
      !props.supportsQuestionAttachments ||
      !props.editorContext.supportsAttachmentUploads ||
      !props.editorContext.canOperateThread
    ) {
      return;
    }
    const maxBytes = props.editorContext.maxFileAttachmentBytes;
    const uploadableFiles =
      maxBytes === null ? [] : questionFiles.filter((file) => file.sizeBytes <= maxBytes);
    for (const attachment of [...questionImages, ...uploadableFiles]) {
      startAttachmentUpload({
        environmentId: props.environmentId,
        image: attachment,
        draftTarget: questionDraftTarget,
      });
    }
  }, [
    isCustomAnswerOpen,
    props.editorContext.canOperateThread,
    props.editorContext.maxFileAttachmentBytes,
    props.editorContext.supportsAttachmentUploads,
    props.environmentId,
    props.supportsQuestionAttachments,
    questionDraftTarget,
    questionFiles,
    questionImages,
  ]);

  const removeQuestionImage = (imageId: string) => {
    if (!questionDraftTarget || isResponding) return;
    const image = questionImages.find((entry) => entry.id === imageId);
    if (image) {
      releaseDraftAttachments([image]);
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
    useComposerDraftStore.getState().removeImage(questionDraftTarget, imageId);
  };

  const removeQuestionFile = (fileId: string) => {
    if (!questionDraftTarget || isResponding) return;
    const file = questionFiles.find((entry) => entry.id === fileId);
    if (file) releaseDraftAttachments([file]);
    useComposerDraftStore.getState().removeFile(questionDraftTarget, fileId);
  };

  const handleToggleOption = (questionId: string, optionValue: string) => {
    setExpandedCustomQuestionKey(null);
    props.onToggleOption(questionId, optionValue);
  };

  const handleSelectCustomAnswer = (questionId: string) => {
    if (!activePendingUserInput) return;
    setExpandedCustomQuestionKey(`${activePendingUserInput.requestId}:${questionId}`);
    requestInlineFocus();
    props.onSelectCustomAnswer(questionId);
  };

  const handleAdvanceFromOptions = () => {
    if (activePendingProgress && !activePendingProgress.isLastQuestion) {
      requestInlineFocus();
    }
    props.onAdvance(
      requestModelSelection !== null ? { modelSelection: requestModelSelection } : undefined,
    );
  };

  const handlePrevious = () => {
    requestInlineFocus();
    props.onPrevious();
  };

  const handleCollapseCustomAnswer = () => {
    setExpandedCustomQuestionKey(null);
    if (activePendingUserInput) {
      setExplicitModelPick((existing) =>
        existing?.requestId === activePendingUserInput.requestId ? null : existing,
      );
    }
    if (questionDraftTarget) {
      useComposerDraftStore.getState().clearDraftModelSelection(questionDraftTarget);
    }
  };

  const questionAttachmentsStrip =
    !isCustomAnswerOpen &&
    questionDraftTarget &&
    (questionImages.length > 0 || questionFiles.length > 0 || preparingCount > 0) ? (
      <div className="flex flex-wrap items-center gap-1.5" data-question-attachments="true">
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
                      draftTarget: questionDraftTarget,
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
                      draftTarget: questionDraftTarget,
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

  const customAnswerComposer =
    isCustomAnswerOpen &&
    questionDraftTarget &&
    activePendingUserInput &&
    activeQuestion &&
    activePendingProgress ? (
      <QuestionAnswerInlineComposer
        key={questionDraftTarget}
        environmentId={props.environmentId}
        draftTarget={questionDraftTarget}
        questionRequestKeys={questionRequestKeys}
        questionId={activeQuestion.id}
        initialPrompt={activePendingProgress.customAnswer}
        literalText={activeQuestion.initialAnswer !== undefined}
        canCollapse={activeQuestion.options.length > 0}
        autoFocusNonce={autoFocusNonce}
        pendingAction={{
          questionIndex: activePendingQuestionIndex,
          isLastQuestion: activePendingProgress.isLastQuestion,
          canAdvance: activePendingProgress.canAdvance,
          isResponding,
          isComplete: activePendingProgress.isComplete,
        }}
        inheritedModelSelection={requestModelSelection}
        onPromptChange={(value) => props.onChangeCustomAnswer(activeQuestion.id, value)}
        onModelSelectionChange={(selection) => {
          setExplicitModelPick({
            requestId: activePendingUserInput.requestId,
            selection,
          });
        }}
        onPrevious={handlePrevious}
        onSubmit={(selection) => {
          if (!activePendingProgress.isLastQuestion) {
            requestInlineFocus();
          }
          const resolvedSelection = selection ?? requestModelSelection;
          props.onAdvance(
            resolvedSelection !== null ? { modelSelection: resolvedSelection } : undefined,
          );
        }}
        onCollapse={handleCollapseCustomAnswer}
        editorContext={props.editorContext}
      />
    ) : null;

  return (
    <div
      className={cn(
        "chat-content-lane @container/composer-surface",
        // Match the visible gap between queued message bubbles (gap-1 + xs action row + gap-3).
        props.hasQueuedTurnsBelow ? "mb-11 sm:mb-10" : "mb-3",
      )}
    >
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
          onToggleOption={handleToggleOption}
          customAnswerSelected={isCustomAnswerOpen}
          onSelectCustomAnswer={handleSelectCustomAnswer}
          customAnswerComposer={customAnswerComposer}
          questionAttachments={questionAttachmentsStrip}
          onAdvance={handleAdvanceFromOptions}
          onPrevious={handlePrevious}
          onDismiss={props.onDismiss}
        />
      </ComposerBanner.Root>
    </div>
  );
});
