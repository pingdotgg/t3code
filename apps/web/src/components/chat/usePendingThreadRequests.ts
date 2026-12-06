import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
  type UserInputAttachments,
} from "@t3tools/contracts";
import {
  derivePendingThreadRequests,
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState, type RefObject, type SetStateAction } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  composerTargetKey,
  countComposerAttachmentsIncludingStored,
  type ComposerThreadDraftState,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import { fileContextReference } from "../../lib/composerContextRecords";
import { composerDraftContentChanged } from "./composerSend.logic";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  withdrawDisplacedCustomAnswerFromPrompt,
  derivePendingUserInputProgress,
  answerContextRecords,
  projectPendingUserInputAnswer,
  threadContextsReferencedByAnswer,
} from "../../pendingUserInput";
import {
  changeQuestionAttachmentPreparation,
  moveDraftAttachments,
  questionAttachmentDraftId,
  setQuestionAttachmentsAside,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  type PendingUserInput,
} from "../../session-logic";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { toastManager } from "../ui/toast";

import type { ChatComposerHandle } from "./ChatComposer";
import {
  countPreparingComposerImages,
  getPreparingComposerImages,
  movedPreparingImageThread,
  returnPreparingComposerImagesFromThread,
} from "./preparingComposerImages";

const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PENDING_REQUESTS = { approvals: [], userInputs: [] } as const;
const NO_PENDING_APPROVALS: ReturnType<typeof derivePendingApprovals> = [];
const NO_PENDING_USER_INPUTS: ReturnType<typeof derivePendingUserInputs> = [];

interface PendingUserInputDraftScope {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly supportsQuestionAttachments: boolean;
}

function pendingUserInputDraftKeys(scope: PendingUserInputDraftScope) {
  const { environmentId, activeThreadId, activePendingUserInput } = scope;
  return {
    requestKey: userInputDraftKey(environmentId, activeThreadId, activePendingUserInput?.requestId),
    questionKeys:
      activeThreadId && activePendingUserInput
        ? activePendingUserInput.questions.map((question) =>
            questionAttachmentDraftId(
              environmentId,
              activeThreadId,
              activePendingUserInput.requestId,
              question.id,
            ),
          )
        : [],
  };
}

const selectQuestionComposerDrafts =
  (keys: ReadonlyArray<string>) =>
  (state: { readonly draftsByThreadKey: Record<string, ComposerThreadDraftState> }) =>
    Object.fromEntries(keys.map((key) => [key, state.draftsByThreadKey[key]]));

const selectQuestionUploadsBlocked =
  (
    keys: ReadonlyArray<string>,
    questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
    environmentId: EnvironmentId,
  ) =>
  (state: ReturnType<typeof useAttachmentUploadStore.getState>) =>
    Object.fromEntries(
      keys.map((key) => {
        const draft = questionComposerDrafts[key];
        const attachments = draft ? [...draft.images, ...draft.files] : [];
        return [
          key,
          attachments.some((attachment) => {
            const upload = state.uploadsByImageId[attachment.id];
            return upload?.status !== "ready" || upload.environmentId !== environmentId;
          }),
        ];
      }),
    );

const selectQuestionPreparations =
  (keys: ReadonlyArray<string>) => (state: { readonly counts: Record<string, number> }) =>
    Object.fromEntries(keys.map((key) => [key, state.counts[key] ?? 0]));

function deriveActivePendingDraft(
  scope: PendingUserInputDraftScope,
  storedPendingAnswerDrafts: Record<string, PendingUserInputDraftAnswer>,
  activePendingQuestionIndex: number,
  questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
  questionUploadsBlocked: Record<string, boolean>,
  questionPreparations: Record<string, number>,
) {
  const { environmentId, activeThreadId, activePendingUserInput, supportsQuestionAttachments } =
    scope;
  // Suggested answers are shown until the user edits them; only edits are stored.
  const activePendingAnswerDrafts: Record<string, PendingUserInputDraftAnswer> =
    activePendingUserInput
      ? seedUserInputDraftAnswers(activePendingUserInput.questions, storedPendingAnswerDrafts)
      : storedPendingAnswerDrafts;
  const activePendingDraftAnswers =
    !activePendingUserInput || !activeThreadId
      ? EMPTY_PENDING_USER_INPUT_ANSWERS
      : Object.fromEntries(
          activePendingUserInput.questions.map((question) => {
            const key = questionAttachmentDraftId(
              environmentId,
              activeThreadId,
              activePendingUserInput.requestId,
              question.id,
            );
            const draft = questionComposerDrafts[key];
            const attachments = draft ? [...draft.images, ...draft.files] : [];
            return [
              question.id,
              {
                ...activePendingAnswerDrafts[question.id],
                attachmentCount: attachments.length,
                attachmentsBlocked:
                  (attachments.length > 0 && !supportsQuestionAttachments) ||
                  (questionPreparations[key] ?? 0) > 0 ||
                  questionUploadsBlocked[key] === true,
              },
            ];
          }),
        );
  const activePendingProgress = activePendingUserInput
    ? derivePendingUserInputProgress(
        activePendingUserInput.questions,
        activePendingDraftAnswers,
        activePendingQuestionIndex,
      )
    : null;
  const activePendingResolvedAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers)
    : null;
  return {
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
  };
}

/**
 * The open question's answers, position and progress. These change on every keystroke, so
 * the composer subscribes to them rather than the chat view.
 */
export function usePendingUserInputDraft(scope: PendingUserInputDraftScope) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const storedPendingAnswerDrafts = usePendingUserInputAnswers(
    (state) => state[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
  );
  const activePendingQuestionIndex = usePendingUserInputQuestionIndex(
    (state) => state[requestKey] ?? 0,
  );
  const questionComposerDrafts = useComposerDraftStore(
    useShallow(selectQuestionComposerDrafts(keys)),
  );
  const questionUploadsBlocked = useAttachmentUploadStore(
    useShallow(selectQuestionUploadsBlocked(keys, questionComposerDrafts, scope.environmentId)),
  );
  const questionPreparations = useQuestionAttachmentPreparation(
    useShallow(selectQuestionPreparations(keys)),
  );
  return deriveActivePendingDraft(
    scope,
    storedPendingAnswerDrafts,
    activePendingQuestionIndex,
    questionComposerDrafts,
    questionUploadsBlocked,
    questionPreparations,
  );
}

// Request callbacks read drafts when called, so the chat view never subscribes to them.
function readPendingUserInputDraft(scope: PendingUserInputDraftScope) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const questionComposerDrafts = selectQuestionComposerDrafts(keys)(
    useComposerDraftStore.getState(),
  );
  return deriveActivePendingDraft(
    scope,
    usePendingUserInputAnswers.getState()[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
    usePendingUserInputQuestionIndex.getState()[requestKey] ?? 0,
    questionComposerDrafts,
    selectQuestionUploadsBlocked(
      keys,
      questionComposerDrafts,
      scope.environmentId,
    )(useAttachmentUploadStore.getState()),
    selectQuestionPreparations(keys)(useQuestionAttachmentPreparation.getState()),
  );
}

function attachmentTransferFailureMessage(reason: "limit" | "storage" | "conflict"): string {
  switch (reason) {
    case "storage":
      return m(
        msg(
          "Local storage is unavailable or full. Try again after freeing space or allowing storage.",
        ),
      );
    case "conflict":
      return m(msg("Attachments changed in another tab. Reload and try again."));
    case "limit":
      return m(msg("The attachment limit has been reached."));
  }
}

function makePendingCustomAnswerSetter(input: {
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingRequestKey: string;
  readonly writePrompt: (prompt: string) => void;
  readonly withdrawRestoredAnswer: (questionId: string, value: string) => boolean;
  readonly setPendingUserInputAnswersByRequestId: (
    update: SetStateAction<Record<string, Record<string, PendingUserInputDraftAnswer>>>,
  ) => void;
}) {
  return (questionId: string, value: string): boolean => {
    const { activePendingUserInput, activePendingRequestKey } = input;
    if (!activePendingUserInput) {
      return false;
    }
    const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
    if (!question || question.allowCustomAnswer === false) {
      return false;
    }
    if (!input.withdrawRestoredAnswer(questionId, value)) {
      return false;
    }
    input.writePrompt(value);
    input.setPendingUserInputAnswersByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: {
        ...existing[activePendingRequestKey],
        [questionId]: setPendingUserInputCustomAnswer(
          question,
          existing[activePendingRequestKey]?.[questionId],
          value,
        ),
      },
    }));
    // Resetting selection before rendering can re-enter Lexical with stale skill-token offsets.
    return true;
  };
}

export function usePendingThreadRequests(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: ThreadStructure | null;
  readonly supportsQuestionAttachments: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly setComposerDraftPrompt: (target: ScopedThreadRef | DraftId, prompt: string) => void;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<Pick<ChatComposerHandle, "resetCursorState"> | null>;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
}) {
  const {
    environmentId,
    activeThreadId,
    serverProjection,
    supportsQuestionAttachments,
    composerDraftTarget,
    promptRef,
    composerRef,
    setThreadError,
  } = input;
  const respondToThreadApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissThreadUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const userInputResponsesInFlight = useRef(new Set<string>());
  // In the order the text went into the thread draft, which is how a copy is found again.
  const displacedAnswers = useRef<
    Array<{
      readonly draft: string;
      readonly key: string;
      readonly text: string;
      readonly fileReferences: ReadonlyArray<string>;
      readonly attachmentIds: ReadonlyArray<string>;
      readonly threadContextIds: ReadonlyArray<string>;
    }>
  >([]);
  // This hook outlives a thread switch, and each thread has its own draft.
  const displacedDraftKey =
    typeof composerDraftTarget === "string"
      ? composerDraftTarget
      : `${composerDraftTarget.environmentId}:${composerDraftTarget.threadId}`;
  const [respondingRequestIds, setRespondingRequestIds] = useState<RuntimeRequestId[]>([]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    RuntimeRequestId[]
  >([]);
  const setPendingUserInputAnswersByRequestId = usePendingUserInputAnswers.setState;
  const setPendingUserInputQuestionIndexByRequestId = usePendingUserInputQuestionIndex.setState;
  const pendingRequests =
    serverProjection !== null && serverProjection.thread.id === activeThreadId
      ? derivePendingThreadRequests(serverProjection)
      : NO_PENDING_REQUESTS;
  // The projection changes on every streamed event, so shared empties keep the
  // composer and approval panel from re-rendering while nothing is pending.
  const pendingApprovals =
    pendingRequests.approvals.length === 0
      ? NO_PENDING_APPROVALS
      : derivePendingApprovals(pendingRequests.approvals);
  const pendingUserInputs =
    pendingRequests.userInputs.length === 0
      ? NO_PENDING_USER_INPUTS
      : derivePendingUserInputs(pendingRequests.userInputs);
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingRequestKey = userInputDraftKey(
    environmentId,
    activeThreadId,
    activePendingUserInput?.requestId,
  );
  const draftScope = {
    environmentId,
    activeThreadId,
    activePendingUserInput,
    supportsQuestionAttachments,
  };
  const activePendingIsResponding = activePendingUserInput
    ? activePendingUserInput.responseCapability === "not_resumable" ||
      respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const activePendingApproval = pendingApprovals[0] ?? null;

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    if (
      pendingApprovals.find((approval) => approval.requestId === requestId)?.responseCapability !==
      "live"
    )
      return;

    setRespondingRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await respondToThreadApproval({
      environmentId,
      input: {
        threadId: activeThreadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThreadId,
        thrownErrorMessage(error, m) ?? m(msg("Failed to submit approval decision.")),
      );
    }
    setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };
  const onRespondToApprovalStable = useStableCallback(onRespondToApproval);

  const onRespondToUserInput = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    const pendingInput = pendingUserInputs.find((input) => input.requestId === requestId);
    if (!pendingInput || pendingInput.responseCapability === "not_resumable") return;
    const responseKey = JSON.stringify([environmentId, activeThreadId, requestId]);
    if (userInputResponsesInFlight.current.has(responseKey)) return;
    userInputResponsesInFlight.current.add(responseKey);
    const answerDraftKey = userInputDraftKey(environmentId, activeThreadId, requestId);
    const answerDraftBeforePreparation = usePendingUserInputAnswers.getState()[answerDraftKey];
    setRespondingUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const prepareAndRespond = async () => {
      const attachmentsByQuestionId = new Map<string, UserInputAttachments[string]>();
      const providerAnswers = { ...answers };
      const threadDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      const questionDrafts = pendingInput.questions.map((question) => {
        const target = questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          requestId,
          question.id,
        );
        const draft = useComposerDraftStore.getState().getComposerDraft(target);
        return { question, target, draft };
      });
      for (const { question, target, draft } of questionDrafts) {
        if ((useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0) return;
        // A skipped optional question has no entry and must not gain an undefined one.
        if (Object.hasOwn(answers, question.id)) {
          providerAnswers[question.id] = projectPendingUserInputAnswer(
            answers[question.id],
            answerContextRecords(draft, threadDraft),
          );
        }
        const attachments = draft ? [...draft.images, ...draft.files] : [];
        if (attachments.length === 0) continue;
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: attachments,
          draftTarget: target,
        });
        if (
          composerDraftContentChanged(
            draft,
            useComposerDraftStore.getState().getComposerDraft(target),
          )
        ) {
          setThreadError(
            activeThreadId,
            m(msg("Answer changed while preparing attachments. Review it and send again.")),
          );
          return;
        }
        const uploaded = getUploadedAttachments({ environmentId, images: attachments });
        if (!uploaded) {
          setThreadError(
            activeThreadId,
            m(msg("Wait for attachments to finish uploading, or remove failed uploads.")),
          );
          return;
        }
        attachmentsByQuestionId.set(question.id, uploaded as UserInputAttachments[string]);
      }
      if (
        usePendingUserInputAnswers.getState()[answerDraftKey] !== answerDraftBeforePreparation ||
        questionDrafts.some(
          ({ target, draft }) =>
            (useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0 ||
            composerDraftContentChanged(
              draft,
              useComposerDraftStore.getState().getComposerDraft(target),
            ),
        )
      ) {
        setThreadError(
          activeThreadId,
          m(msg("Answer changed while preparing attachments. Review it and send again.")),
        );
        return;
      }
      const result = await respondToThreadUserInput({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          answers: providerAnswers,
          ...(attachmentsByQuestionId.size > 0
            ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
            : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThreadId,
          thrownErrorMessage(error, m) ?? m(msg("Failed to submit user input.")),
        );
      }
      return result;
    };
    return prepareAndRespond().finally(() => {
      userInputResponsesInFlight.current.delete(responseKey);
      setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    });
  };

  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (!activeThreadId) return;

    setRespondingUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await dismissThreadUserInput({
      environmentId,
      input: { threadId: activeThreadId, requestId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThreadId,
        thrownErrorMessage(error, m) ?? m(msg("Failed to dismiss the question.")),
      );
    }
    setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };
  const onDismissUserInputStable = useStableCallback(onDismissUserInput);

  const setActivePendingUserInputQuestionIndex = (nextQuestionIndex: number) => {
    if (!activePendingUserInput) {
      return;
    }
    setPendingUserInputQuestionIndexByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: nextQuestionIndex,
    }));
  };

  const onSelectActivePendingUserInputOption = (questionId: string, optionValue: string) => {
    if (!activePendingUserInput) {
      return false;
    }
    // The option replaces the custom answer. Anything typed there is the user's text, so it
    // goes back to the thread draft instead of vanishing, with what was attached to it.
    const displacedAnswer =
      readPendingUserInputDraft(draftScope).activePendingDraftAnswers[questionId]?.customAnswer;
    const questionTarget = activeThreadId
      ? questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          questionId,
        )
      : null;
    // The answer can be attachments alone, so they leave the question with or without text.
    // Without room for them the option is not taken: they would be sent with it.
    const promptBeforeTransfer =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const existingFileContextIdsBeforeTransfer = new Set(
      collectInlineContextIds(promptBeforeTransfer),
    );
    const attachmentIds =
      activeThreadId && questionTarget
        ? setQuestionAttachmentsAside(questionTarget, composerDraftTarget, {
            environmentId,
            threadId: activeThreadId,
          })
        : [];
    if (typeof attachmentIds === "string") {
      toastManager.add({
        type: "error",
        title: attachmentTransferFailureMessage(attachmentIds),
        data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
      });
      return false;
    }
    const draftAfterTransfer = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    const movedIdSet = new Set(attachmentIds);
    const fileContextIdsAfterTransfer = new Set(
      collectInlineContextIds(draftAfterTransfer?.prompt ?? ""),
    );
    const addedFileReferences = (draftAfterTransfer?.files ?? [])
      .filter((file) => movedIdSet.has(file.id))
      .map((file) => fileContextReference(file))
      .filter(
        (reference) =>
          !existingFileContextIdsBeforeTransfer.has(reference.contextId) &&
          fileContextIdsAfterTransfer.has(reference.contextId),
      )
      .map(formatInlineContextReference);
    const trimmedDisplacedAnswer = displacedAnswer?.trim() ?? "";
    if (trimmedDisplacedAnswer.length > 0) {
      const store = useComposerDraftStore.getState();
      const referenced = questionTarget
        ? threadContextsReferencedByAnswer(
            displacedAnswer ?? "",
            store.getComposerDraft(questionTarget)?.threadContexts ?? [],
          )
        : [];
      const alreadyDisplacedContextIds = new Set(
        displacedAnswers.current
          .filter((entry) => entry.draft === displacedDraftKey)
          .flatMap((entry) => entry.threadContextIds),
      );
      const carried = store.carryDisplacedAnswers(composerDraftTarget, [displacedAnswer ?? ""], {
        threadContexts: referenced,
      });
      if (carried.changed) {
        const addedContextIds = new Set(carried.addedThreadContextIds);
        const displacedThreadContextIds = referenced
          .map((record) => record.contextId)
          .filter(
            (contextId) =>
              addedContextIds.has(contextId) || alreadyDisplacedContextIds.has(contextId),
          );
        displacedAnswers.current.push({
          draft: displacedDraftKey,
          key: `${activePendingRequestKey}:${questionId}`,
          text: displacedAnswer ?? "",
          fileReferences: addedFileReferences,
          attachmentIds,
          threadContextIds: displacedThreadContextIds,
        });
        toastManager.add({
          type: "info",
          title: m(msg("Your typed text was set aside")),
          description: m(msg("It will be back in the composer once the question is answered.")),
          data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
        });
      }
    } else if (addedFileReferences.length > 0) {
      displacedAnswers.current.push({
        draft: displacedDraftKey,
        key: `${activePendingRequestKey}:${questionId}`,
        text: "",
        fileReferences: addedFileReferences,
        attachmentIds,
        threadContextIds: [],
      });
    }
    setPendingUserInputAnswersByRequestId((existing) => {
      const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
      if (!question) {
        return existing;
      }

      return {
        ...existing,
        [activePendingRequestKey]: {
          ...existing[activePendingRequestKey],
          [questionId]: togglePendingUserInputOptionSelection(
            question,
            existing[activePendingRequestKey]?.[questionId],
            optionValue,
          ),
        },
      };
    });
    promptRef.current = "";
    composerRef.current?.resetCursorState({ cursor: 0 });
    return true;
  };
  const onSelectActivePendingUserInputOptionStable = useStableCallback(
    onSelectActivePendingUserInputOption,
  );

  const writePrompt = useStableCallback((prompt: string) => {
    promptRef.current = prompt;
  });
  // Undo can put set-aside text back into the answer; left in the draft too, it is sent twice.
  const withdrawRestoredAnswer = useStableCallback((questionId: string, value: string): boolean => {
    const key = `${activePendingRequestKey}:${questionId}`;
    const entries = displacedAnswers.current;
    const index = entries.findLastIndex(
      (entry) =>
        entry.draft === displacedDraftKey &&
        entry.key === key &&
        entry.text.trim().length > 0 &&
        entry.text.trim() === value.trim(),
    );
    const displaced = entries[index];
    if (displaced === undefined) return true;
    const later = entries
      .slice(index + 1)
      .filter((entry) => entry.draft === displaced.draft)
      .map((entry) => ({
        text: entry.text,
        fileReferences: entry.fileReferences,
      }));
    const displacedBlock = {
      text: displaced.text,
      fileReferences: displaced.fileReferences,
    };
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = withdrawDisplacedCustomAnswerFromPrompt(
      currentPrompt,
      displacedBlock,
      later,
    );
    const nextPromptReferencedIds = new Set(collectInlineContextIds(nextPrompt));
    const removedThreadContextIds = new Set(
      displaced.threadContextIds.filter((contextId) => !nextPromptReferencedIds.has(contextId)),
    );
    let promptAppliedInTransfer = false;
    let preparingReturnTarget: {
      readonly thread: ScopedThreadRef;
      readonly questionTarget: DraftId;
      readonly ids: ReadonlySet<string>;
    } | null = null;
    if (activeThreadId && activePendingUserInput && displaced.attachmentIds.length > 0) {
      const questionTarget = questionAttachmentDraftId(
        environmentId,
        activeThreadId,
        activePendingUserInput.requestId,
        questionId,
      );
      const thread = { environmentId, threadId: activeThreadId };
      const sources =
        composerTargetKey(thread) === composerTargetKey(composerDraftTarget)
          ? [composerDraftTarget]
          : [composerDraftTarget, thread];
      const ids = new Set(displaced.attachmentIds);
      const store = useComposerDraftStore.getState();
      const liveReturningIds = new Set<string>();
      for (const source of sources) {
        const draft = store.getComposerDraft(source);
        if (!draft) continue;
        for (const image of draft.images) {
          if (ids.has(image.id)) liveReturningIds.add(image.id);
        }
        for (const file of draft.files) {
          if (ids.has(file.id)) liveReturningIds.add(file.id);
        }
      }
      const returningPreparingCount = getPreparingComposerImages(composerTargetKey(thread)).filter(
        (image) =>
          ids.has(image.id) &&
          !liveReturningIds.has(image.id) &&
          movedPreparingImageThread(image) !== undefined,
      ).length;
      const requestQuestionKeys = pendingUserInputDraftKeys(draftScope).questionKeys;
      const preparationCounts = useQuestionAttachmentPreparation.getState().counts;
      const requestPreparingCount = requestQuestionKeys.reduce(
        (total, questionKey) =>
          total +
          Math.max(preparationCounts[questionKey] ?? 0, countPreparingComposerImages(questionKey)),
        0,
      );
      const storedScopeCount = countComposerAttachmentsIncludingStored(requestQuestionKeys);
      if (storedScopeCount === null) {
        toastManager.add({
          type: "error",
          title: attachmentTransferFailureMessage("storage"),
          data: {
            threadRef: { environmentId, threadId: activeThreadId },
          },
        });
        return false;
      }
      if (
        storedScopeCount + requestPreparingCount + returningPreparingCount >
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS
      ) {
        toastManager.add({
          type: "error",
          title: attachmentTransferFailureMessage("limit"),
          data: {
            threadRef: { environmentId, threadId: activeThreadId },
          },
        });
        return false;
      }
      const applyPromptInTransfer =
        liveReturningIds.size > 0 &&
        (nextPrompt !== currentPrompt || removedThreadContextIds.size > 0);
      const moved = moveDraftAttachments(sources, questionTarget, ids, {
        maxDestinationAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        capacityScopeTargets: requestQuestionKeys,
        reservedAttachments: requestPreparingCount + returningPreparingCount,
        ...(applyPromptInTransfer
          ? {
              promptByTarget: [
                {
                  target: composerDraftTarget,
                  prompt: nextPrompt,
                  ...(removedThreadContextIds.size > 0
                    ? { removeThreadContextIds: removedThreadContextIds }
                    : {}),
                },
              ],
            }
          : {}),
      });
      if (typeof moved === "string") {
        toastManager.add({
          type: "error",
          title: attachmentTransferFailureMessage(moved),
          data: {
            threadRef: { environmentId, threadId: activeThreadId },
          },
        });
        return false;
      }
      promptAppliedInTransfer = applyPromptInTransfer;
      for (const id of moved) ids.delete(id);
      // Images set aside while preparing finish, or are still preparing, in the thread draft.
      if (ids.size > 0) {
        preparingReturnTarget = { thread, questionTarget, ids };
      }
    }
    if (!promptAppliedInTransfer) {
      const latestPrompt =
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
      const withdrawnPrompt =
        latestPrompt === nextPrompt
          ? latestPrompt
          : withdrawDisplacedCustomAnswerFromPrompt(latestPrompt, displacedBlock, later);
      const remainingReferencedIds = new Set(collectInlineContextIds(withdrawnPrompt));
      const staleIds = new Set(
        displaced.threadContextIds.filter((contextId) => !remainingReferencedIds.has(contextId)),
      );
      const updateResult = useComposerDraftStore
        .getState()
        .updatePromptWithoutConflict(
          composerDraftTarget,
          withdrawnPrompt,
          staleIds.size > 0 ? { removeThreadContextIds: staleIds } : undefined,
        );
      if (updateResult === "conflict") {
        toastManager.add({
          type: "error",
          title: attachmentTransferFailureMessage("conflict"),
          data: {
            threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null,
          },
        });
        return false;
      }
    }
    if (preparingReturnTarget !== null) {
      const preparing = returnPreparingComposerImagesFromThread(
        preparingReturnTarget.thread,
        preparingReturnTarget.questionTarget,
        preparingReturnTarget.ids,
      );
      changeQuestionAttachmentPreparation(preparingReturnTarget.questionTarget, preparing.length);
    }
    displacedAnswers.current = entries.filter((entry) => entry !== displaced);
    return true;
  });
  const onChangeActivePendingUserInputCustomAnswer = makePendingCustomAnswerSetter({
    activePendingUserInput,
    activePendingRequestKey,
    writePrompt,
    withdrawRestoredAnswer,
    setPendingUserInputAnswersByRequestId,
  });

  const onAdvanceActivePendingUserInput = () => {
    if (!activePendingUserInput || activePendingUserInput.responseCapability === "not_resumable") {
      return;
    }
    const { activePendingProgress, activePendingResolvedAnswers } =
      readPendingUserInputDraft(draftScope);
    if (!activePendingProgress) return;
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResolvedAnswers) {
        void onRespondToUserInput(activePendingUserInput.requestId, activePendingResolvedAnswers);
      }
      return;
    }
    if (!activePendingProgress.canAdvance) return;
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  };
  const onAdvanceActivePendingUserInputStable = useStableCallback(onAdvanceActivePendingUserInput);

  const onPreviousActivePendingUserInputQuestion = () => {
    const { activePendingProgress } = readPendingUserInputDraft(draftScope);
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  };
  const onPreviousActivePendingUserInputQuestionStable = useStableCallback(
    onPreviousActivePendingUserInputQuestion,
  );

  return {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  };
}
