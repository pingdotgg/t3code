import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, HelpCircleIcon, ShieldIcon } from "lucide-react";
import { useState } from "react";

import {
  derivePendingApprovals,
  derivePendingUserInputs,
  type PendingApproval,
  type PendingUserInput,
} from "../../session-logic";
import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { Button } from "../ui/button";

const APPROVAL_LABEL_MESSAGES: Readonly<Record<PendingApproval["requestKind"], string>> = {
  command: msg("Command approval"),
  "file-change": msg("File change approval"),
  "file-read": msg("File read approval"),
  permission: msg("Permission approval"),
  "mcp-elicitation": msg("App access approval"),
};

export function FloatingBotPendingRequests({
  threadRef,
  onError,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respondApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const [busyIds, setBusyIds] = useState<ReadonlyArray<RuntimeRequestId>>([]);

  if (projection === null) return null;
  const pending = derivePendingThreadRequests(projection);
  const approvals = derivePendingApprovals(pending.approvals);
  const userInputs = derivePendingUserInputs(pending.userInputs);
  if (approvals.length === 0 && userInputs.length === 0) return null;

  const markBusy = (id: RuntimeRequestId) =>
    setBusyIds((current) => (current.includes(id) ? current : [...current, id]));
  const unmarkBusy = (id: RuntimeRequestId) =>
    setBusyIds((current) => current.filter((entry) => entry !== id));

  const handleRespondApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    markBusy(requestId);
    const result = await respondApproval({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId, decision },
    });
    unmarkBusy(requestId);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not respond to approval")));
    }
  };

  const handleSubmitUserInput = async (
    requestId: RuntimeRequestId,
    answers: Readonly<Record<string, string | ReadonlyArray<string>>>,
  ): Promise<boolean> => {
    markBusy(requestId);
    const result = await respondUserInput({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId, answers },
    });
    unmarkBusy(requestId);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not submit answer")));
      return false;
    }
    return result._tag === "Success";
  };

  const handleDismissUserInput = async (requestId: RuntimeRequestId) => {
    markBusy(requestId);
    const result = await dismissUserInput({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId },
    });
    unmarkBusy(requestId);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not dismiss question")));
    }
  };

  const activeApproval = approvals[0];
  const activeInput = activeApproval === undefined ? userInputs[0] : undefined;
  const activeApprovalLabel =
    activeApproval !== undefined ? m(APPROVAL_LABEL_MESSAGES[activeApproval.requestKind]) : "";

  return (
    <div className="pointer-events-auto flex shrink-0 flex-col gap-1.5">
      {activeApproval !== undefined ? (
        <div
          role="group"
          aria-label={activeApprovalLabel}
          data-floating-glass-rect="pending"
          data-floating-glass-radius="12"
          className="floating-bot-glass-island floating-bot-pending-card flex flex-col gap-1.5 rounded-xl px-2.5 py-2 text-2xs"
        >
          <div className="flex items-center gap-1.5">
            <ShieldIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {activeApproval.appName
                ? `${activeApprovalLabel} · ${activeApproval.appName}`
                : activeApprovalLabel}
            </span>
            {approvals.length > 1 ? (
              <span className="shrink-0 text-3xs text-muted-foreground">1/{approvals.length}</span>
            ) : null}
          </div>
          {activeApproval.detail ? (
            <div className="line-clamp-2 rounded-md border border-foreground/10 bg-foreground/5 px-2 py-1 font-mono text-3xs text-foreground/90 select-text wrap-anywhere">
              {activeApproval.detail}
            </div>
          ) : null}
          {activeApproval.reason ? (
            <p className="line-clamp-2 text-3xs text-muted-foreground">{activeApproval.reason}</p>
          ) : null}
          {activeApproval.responseCapability === "live" ? (
            <div className="flex flex-wrap items-center justify-end gap-1">
              <ComposerPendingApprovalActions
                environmentId={threadRef.environmentId}
                requestId={activeApproval.requestId}
                disabled={!canOperate}
                isResponding={busyIds.includes(activeApproval.requestId)}
                canRespond
                options={activeApproval.options}
                onRespondToApproval={handleRespondApproval}
              />
            </div>
          ) : (
            <p className="text-3xs text-warning-foreground">
              {gt`Provider process is gone. Interrupt or restart the run to respond.`}
            </p>
          )}
        </div>
      ) : null}

      {activeInput !== undefined ? (
        <FloatingBotUserInputCard
          key={activeInput.requestId}
          request={activeInput}
          disabled={!canOperate || busyIds.includes(activeInput.requestId)}
          onSubmit={(answers) => handleSubmitUserInput(activeInput.requestId, answers)}
          onDismiss={() => void handleDismissUserInput(activeInput.requestId)}
        />
      ) : null}
    </div>
  );
}

function FloatingBotUserInputCard({
  request,
  disabled,
  onSubmit,
  onDismiss,
}: {
  readonly request: PendingUserInput;
  readonly disabled: boolean;
  readonly onSubmit: (
    answers: Readonly<Record<string, string | ReadonlyArray<string>>>,
  ) => Promise<boolean>;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const [questionIndex, setQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string | ReadonlyArray<string>>>({});
  const [selectedValues, setSelectedValues] = useState<ReadonlyArray<string>>([]);
  const [customText, setCustomText] = useState(request.questions[0]?.initialAnswer ?? "");

  const question = request.questions[questionIndex];
  if (question === undefined) return null;

  const isLast = questionIndex >= request.questions.length - 1;
  const isMultiSelect = question.multiSelect === true;
  const allowCustom = question.allowCustomAnswer !== false;
  const minSelections = question.minSelections ?? (question.required === false ? 0 : 1);

  const advanceWithAnswer = async (value: string | ReadonlyArray<string>) => {
    const nextAnswers = { ...answers, [question.id]: value };
    if (isLast) {
      const ok = await onSubmit(nextAnswers);
      if (ok) {
        setAnswers(nextAnswers);
        setSelectedValues([]);
        setCustomText("");
      }
      return;
    }
    const nextQuestion = request.questions[questionIndex + 1];
    setAnswers(nextAnswers);
    setSelectedValues([]);
    setCustomText(nextQuestion?.initialAnswer ?? "");
    setQuestionIndex((index) => index + 1);
  };

  const toggleMultiOption = (optionValue: string) => {
    setSelectedValues((current) =>
      current.includes(optionValue)
        ? current.filter((entry) => entry !== optionValue)
        : [...current, optionValue],
    );
  };

  const canSubmitCurrent = isMultiSelect
    ? selectedValues.length >= minSelections ||
      (allowCustom && customText.trim().length > 0 && question.minSelections === undefined)
    : allowCustom && customText.trim().length > 0;

  const handleSubmitForm = () => {
    const trimmed = customText.trim();
    if (isMultiSelect) {
      const combined =
        allowCustom && trimmed.length > 0 && !selectedValues.includes(trimmed)
          ? [...selectedValues, trimmed]
          : selectedValues;
      if (combined.length < minSelections) return;
      void advanceWithAnswer(combined);
      return;
    }
    if (!allowCustom || trimmed.length === 0) return;
    void advanceWithAnswer(trimmed);
  };

  return (
    <div
      role="group"
      aria-label={question.header || gt`Bot question`}
      data-floating-glass-rect="pending"
      data-floating-glass-radius="12"
      className="floating-bot-glass-island floating-bot-pending-card flex flex-col gap-1.5 rounded-xl px-2.5 py-2 text-2xs"
    >
      <div className="flex items-start gap-1.5">
        <HelpCircleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-primary" />
        <p className="min-w-0 flex-1 text-xs leading-snug text-foreground">{question.question}</p>
        {request.questions.length > 1 ? (
          <span className="shrink-0 text-3xs text-muted-foreground">
            {questionIndex + 1}/{request.questions.length}
          </span>
        ) : null}
      </div>
      {question.options.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {question.options.map((option) => {
            const optionValue = option.value ?? option.label;
            const selected = isMultiSelect && selectedValues.includes(optionValue);
            return (
              <Button
                key={optionValue}
                size="xs"
                variant={selected ? "default" : "outline"}
                aria-pressed={isMultiSelect ? selected : undefined}
                disabled={disabled}
                onClick={() => {
                  if (isMultiSelect) {
                    toggleMultiOption(optionValue);
                  } else {
                    void advanceWithAnswer(optionValue);
                  }
                }}
              >
                {selected ? <CheckIcon aria-hidden /> : null}
                <span className="text-2xs">{option.label}</span>
              </Button>
            );
          })}
        </div>
      ) : null}
      {allowCustom || isMultiSelect ? (
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            handleSubmitForm();
          }}
        >
          {allowCustom ? (
            <input
              type="text"
              value={customText}
              disabled={disabled}
              onChange={(event) => setCustomText(event.target.value)}
              placeholder={gt`Type an answer…`}
              className="min-w-0 flex-1 rounded-md border border-foreground/15 bg-foreground/5 px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          ) : (
            <div className="flex-1" />
          )}
          <Button size="xs" variant="ghost" type="button" disabled={disabled} onClick={onDismiss}>
            <span className="text-2xs">{gt`Dismiss`}</span>
          </Button>
          <Button size="xs" type="submit" disabled={disabled || !canSubmitCurrent}>
            <span className="text-2xs">{isLast ? gt`Send` : gt`Next`}</span>
          </Button>
        </form>
      ) : (
        <div className="flex justify-end">
          <Button size="xs" variant="ghost" type="button" disabled={disabled} onClick={onDismiss}>
            <span className="text-2xs">{gt`Dismiss`}</span>
          </Button>
        </div>
      )}
    </div>
  );
}
