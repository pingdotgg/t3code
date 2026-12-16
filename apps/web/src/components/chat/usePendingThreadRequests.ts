import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RuntimeRequestId,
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
import { useRef, useState, type SetStateAction } from "react";
import { useShallow } from "zustand/react/shallow";
import { type ComposerThreadDraftState, useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { composerDraftContentChanged } from "./composerSend.logic";
import {
  buildPendingUserInputAnswers,
  formatQueuedQuestionAnswers,
  questionAllowsCustomAnswer,
  questionSetUsesCustomAnswer,
  selectPendingUserInputCustomAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  derivePendingUserInputProgress,
  answerContextRecords,
  projectPendingUserInputAnswer,
} from "../../pendingUserInput";
import {
  hasActiveVoiceInputForQuestionRequest,
  questionAttachmentDraftId,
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
import { newMessageId } from "~/lib/utils";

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

function makePendingCustomAnswerSetter(input: {
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingRequestKey: string;
  readonly setPendingUserInputAnswersByRequestId: (
    update: SetStateAction<Record<string, Record<string, PendingUserInputDraftAnswer>>>,
  ) => void;
}) {
  return (questionId: string, value: string) => {
    const { activePendingUserInput, activePendingRequestKey } = input;
    if (!activePendingUserInput) {
      return;
    }
    const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
    if (!question || question.allowCustomAnswer === false) {
      return;
    }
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
  };
}

function sameModelSelection(
  a: ModelSelection | null | undefined,
  b: ModelSelection | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.instanceId !== b.instanceId || a.model !== b.model) return false;
  const aOpts = a.options ?? [];
  const bOpts = b.options ?? [];
  if (aOpts.length !== bOpts.length) return false;
  return aOpts.every(
    (entry, index) => entry.id === bOpts[index]?.id && entry.value === bOpts[index]?.value,
  );
}

export function usePendingThreadRequests(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: ThreadStructure | null;
  readonly supportsQuestionAttachments: boolean;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly modelSelection?: ModelSelection | null;
}) {
  const m = useMessages();
  const {
    environmentId,
    activeThreadId,
    serverProjection,
    supportsQuestionAttachments,
    setThreadError,
    runtimeMode,
    interactionMode,
    modelSelection,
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
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const setThreadModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    reportFailure: false,
  });
  const userInputResponsesInFlight = useRef(new Set<string>());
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

  const prepareQuestionAttachmentsForSubmission = async (
    threadId: ThreadId,
    pendingInput: PendingUserInput,
    requestId: RuntimeRequestId,
    answerDraftKey: string,
    answerDraftBeforePreparation: Record<string, PendingUserInputDraftAnswer> | undefined,
    answers?: Record<string, unknown>,
  ) => {
    const attachmentsByQuestionId = new Map<string, UserInputAttachments[string]>();
    const flatAttachments: NonNullable<ReturnType<typeof getUploadedAttachments>> = [];
    const providerAnswers = answers ? { ...answers } : undefined;
    const threadDraft = useComposerDraftStore
      .getState()
      .getComposerDraft({ environmentId, threadId });
    const questionDrafts = pendingInput.questions.map((question) => {
      const target = questionAttachmentDraftId(environmentId, threadId, requestId, question.id);
      const draft = useComposerDraftStore.getState().getComposerDraft(target);
      return { question, target, draft };
    });
    for (const { question, target, draft } of questionDrafts) {
      if ((useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0) return null;
      // A skipped optional question has no entry and must not gain an undefined one.
      if (providerAnswers && answers && Object.hasOwn(answers, question.id)) {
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
          threadId,
          m(msg("Answer changed while preparing attachments. Review it and send again.")),
        );
        return null;
      }
      const uploaded = getUploadedAttachments({ environmentId, images: attachments });
      if (!uploaded) {
        setThreadError(
          threadId,
          m(msg("Wait for attachments to finish uploading, or remove failed uploads.")),
        );
        return null;
      }
      attachmentsByQuestionId.set(question.id, uploaded as UserInputAttachments[string]);
      flatAttachments.push(...uploaded);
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
        threadId,
        m(msg("Answer changed while preparing attachments. Review it and send again.")),
      );
      return null;
    }
    return { attachmentsByQuestionId, flatAttachments, providerAnswers };
  };

  const onRespondToUserInput = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
    requestedModelSelection?: ModelSelection | null,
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
      const prepared = await prepareQuestionAttachmentsForSubmission(
        activeThreadId,
        pendingInput,
        requestId,
        answerDraftKey,
        answerDraftBeforePreparation,
        answers,
      );
      if (!prepared) return;
      if (
        requestedModelSelection != null &&
        (modelSelection == null ||
          (requestedModelSelection.instanceId === modelSelection.instanceId &&
            !sameModelSelection(requestedModelSelection, modelSelection)))
      ) {
        const modelResult = await setThreadModelSelection({
          environmentId,
          input: { threadId: activeThreadId, modelSelection: requestedModelSelection },
        });
        if (modelResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(modelResult)) {
            const error = squashAtomCommandFailure(modelResult);
            setThreadError(
              activeThreadId,
              thrownErrorMessage(error, m) ?? m(msg("Could not apply model selection")),
            );
          }
          return modelResult;
        }
      }
      const result = await respondToThreadUserInput({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          answers: prepared.providerAnswers ?? answers,
          ...(prepared.attachmentsByQuestionId.size > 0
            ? { attachmentsByQuestionId: Object.fromEntries(prepared.attachmentsByQuestionId) }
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
      return;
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
  };
  const onSelectActivePendingUserInputOptionStable = useStableCallback(
    onSelectActivePendingUserInputOption,
  );

  const onChangeActivePendingUserInputCustomAnswer = makePendingCustomAnswerSetter({
    activePendingUserInput,
    activePendingRequestKey,
    setPendingUserInputAnswersByRequestId,
  });

  const onSelectActivePendingUserInputCustomAnswer = (questionId: string) => {
    if (!activePendingUserInput) return;
    setPendingUserInputAnswersByRequestId((existing) => {
      const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
      if (!question || !questionAllowsCustomAnswer(question)) return existing;
      return {
        ...existing,
        [activePendingRequestKey]: {
          ...existing[activePendingRequestKey],
          [questionId]: selectPendingUserInputCustomAnswer(
            question,
            existing[activePendingRequestKey]?.[questionId],
          ),
        },
      };
    });
  };
  const onSelectActivePendingUserInputCustomAnswerStable = useStableCallback(
    onSelectActivePendingUserInputCustomAnswer,
  );

  const queueCustomAnswers = async (
    requestId: RuntimeRequestId,
    requestedModelSelection?: ModelSelection | null,
  ) => {
    const targetModelSelection = requestedModelSelection ?? modelSelection;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
    if (
      !activeThreadId ||
      !activePendingUserInput ||
      runtimeMode === undefined ||
      interactionMode === undefined ||
      targetModelSelection == null
    ) {
      if (activeThreadId) {
        setThreadError(activeThreadId, m(msg("Could not queue that answer.")));
      }
      return false;
    }
    const draftAnswers = readPendingUserInputDraft(draftScope).activePendingDraftAnswers;
    const threadDraft = useComposerDraftStore
      .getState()
      .getComposerDraft({ environmentId, threadId: activeThreadId });
    const projectedDraftAnswers: Record<string, PendingUserInputDraftAnswer> = { ...draftAnswers };
    for (const question of activePendingUserInput.questions) {
      const entry = draftAnswers[question.id];
      if (!entry?.customAnswer) continue;
      const questionDraft = useComposerDraftStore
        .getState()
        .getComposerDraft(
          questionAttachmentDraftId(environmentId, activeThreadId, requestId, question.id),
        );
      const projected = projectPendingUserInputAnswer(
        entry.customAnswer,
        answerContextRecords(questionDraft, threadDraft),
      );
      if (typeof projected === "string" && projected !== entry.customAnswer) {
        projectedDraftAnswers[question.id] = { ...entry, customAnswer: projected };
      }
    }
    const text = formatQueuedQuestionAnswers(
      activePendingUserInput.questions,
      projectedDraftAnswers,
    );
    if (!text) return false;
    const responseKey = JSON.stringify([environmentId, activeThreadId, requestId]);
    if (userInputResponsesInFlight.current.has(responseKey)) return false;
    userInputResponsesInFlight.current.add(responseKey);
    const answerDraftKey = userInputDraftKey(environmentId, activeThreadId, requestId);
    const answerDraftBeforePreparation = usePendingUserInputAnswers.getState()[answerDraftKey];
    setRespondingUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const prepareAndQueue = async () => {
      const prepared = await prepareQuestionAttachmentsForSubmission(
        activeThreadId,
        activePendingUserInput,
        requestId,
        answerDraftKey,
        answerDraftBeforePreparation,
      );
      if (!prepared) return false;
      const queued = await startThreadTurn({
        environmentId,
        input: {
          threadId: activeThreadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text,
            attachments: prepared.flatAttachments,
          },
          modelSelection: targetModelSelection,
          runtimeMode,
          interactionMode,
          dispatchMode: "queue",
          queueAhead: true,
          dismissUserInputRequestId: requestId,
        },
      });
      if (queued._tag === "Failure" && !isAtomCommandInterrupted(queued)) {
        const error = squashAtomCommandFailure(queued);
        setThreadError(
          activeThreadId,
          thrownErrorMessage(error, m) ?? m(msg("Failed to queue the answer.")),
        );
        return false;
      }
      return queued._tag === "Success";
    };
    return prepareAndQueue().finally(() => {
      userInputResponsesInFlight.current.delete(responseKey);
      setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    });
  };

  const onAdvanceActivePendingUserInput = (options?: {
    readonly modelSelection?: ModelSelection | null | undefined;
  }) => {
    if (!activePendingUserInput || activePendingUserInput.responseCapability === "not_resumable") {
      return;
    }
    const { activePendingProgress, activePendingResolvedAnswers, activePendingDraftAnswers } =
      readPendingUserInputDraft(draftScope);
    if (!activePendingProgress) return;
    if (activePendingProgress.isLastQuestion) {
      if (
        activeThreadId &&
        hasActiveVoiceInputForQuestionRequest(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          activePendingUserInput.questions,
        )
      ) {
        return;
      }
      const requestedModelSelection = options?.modelSelection ?? null;
      const switchesProviderInstance =
        requestedModelSelection !== null &&
        modelSelection != null &&
        requestedModelSelection.instanceId !== modelSelection.instanceId;
      if (switchesProviderInstance) {
        if (activePendingProgress.isComplete) {
          void queueCustomAnswers(activePendingUserInput.requestId, requestedModelSelection);
        } else if (activeThreadId) {
          setThreadError(activeThreadId, m(msg("Could not queue that answer.")));
        }
        return;
      }
      if (activePendingResolvedAnswers) {
        void onRespondToUserInput(
          activePendingUserInput.requestId,
          activePendingResolvedAnswers,
          requestedModelSelection,
        );
        return;
      }
      if (
        activePendingProgress.isComplete &&
        questionSetUsesCustomAnswer(activePendingUserInput.questions, activePendingDraftAnswers)
      ) {
        void queueCustomAnswers(activePendingUserInput.requestId, requestedModelSelection);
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
    onSelectActivePendingUserInputCustomAnswer: onSelectActivePendingUserInputCustomAnswerStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  };
}
