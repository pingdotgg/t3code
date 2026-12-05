import { type RuntimeRequestId, type ScopedThreadRef } from "@t3tools/contracts";
import { markdownProseDirection, textDirection, type TextDirection } from "~/textDirection";
import { useGT } from "gt-react";
import { memo, use, useEffect, useEffectEvent, useRef, useState } from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { cn } from "~/lib/utils";
import { isEditableFocused } from "~/lib/editableFocus";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import ChatMarkdown from "../ChatMarkdown";

type DraftAnswers = Record<string, PendingUserInputDraftAnswer>;
type PendingQuestion = PendingUserInput["questions"][number];

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: DraftAnswers;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  /** When provided, the parent owns the review-all mode; otherwise the card owns it. */
  reviewAll?: boolean | undefined;
  onToggleReviewAll?: (() => void) | undefined;
  onChangeCustomAnswer?: ((questionId: string, value: string) => void) | undefined;
  onGoToQuestion?: ((index: number) => void) | undefined;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  pendingUserInputs,
  cwd,
  threadRef,
  disabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  reviewAll,
  onToggleReviewAll,
  onChangeCustomAnswer,
  onGoToQuestion,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      prompt={activePrompt}
      cwd={cwd}
      threadRef={threadRef}
      disabled={disabled}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      onDismiss={onDismiss}
      reviewAll={reviewAll}
      onToggleReviewAll={onToggleReviewAll}
      onChangeCustomAnswer={onChangeCustomAnswer}
      onGoToQuestion={onGoToQuestion}
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  reviewAll,
  onToggleReviewAll,
  onChangeCustomAnswer,
  onGoToQuestion,
}: {
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: DraftAnswers;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  reviewAll?: boolean | undefined;
  onToggleReviewAll?: (() => void) | undefined;
  onChangeCustomAnswer?: ((questionId: string, value: string) => void) | undefined;
  onGoToQuestion?: ((index: number) => void) | undefined;
}) {
  const gt = useGT();
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const advance = useStableCallback(onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionValue: string;
  } | null>(null);
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  const [internalReviewAll, setInternalReviewAll] = useState(false);
  const [localCustomAnswers, setLocalCustomAnswers] = useState<Record<string, string>>({});
  const [jumpTargetIndex, setJumpTargetIndex] = useState<number | null>(null);
  const sections = useRef(new Map<string, HTMLDivElement>());
  const isReviewAll = reviewAll ?? internalReviewAll;
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive = progress.customAnswer.trim().length > 0;
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;

  if (
    optimisticSingleSelect &&
    activeQuestion &&
    !activeQuestion.multiSelect &&
    (optimisticSingleSelect.questionId !== activeQuestion.id ||
      (!customAnswerActive &&
        progress.selectedOptionValues.includes(optimisticSingleSelect.optionValue)))
  ) {
    setOptimisticSingleSelect(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the auto-advance timer when the question changes, input is disabled, or the panel unmounts
  useEffect(() => {
    const clearAutoAdvance = () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
    if (disabled || activeQuestion?.id === undefined) clearAutoAdvance();
    return clearAutoAdvance;
  }, [activeQuestion?.id, disabled]);

  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (disabled || isResponding) return;
    if (activeQuestion?.multiSelect) {
      onToggleOption(questionId, optionValue);
      return;
    }
    setOptimisticSingleSelect({ questionId, optionValue });
    onToggleOption(questionId, optionValue);
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      advance();
    }, 200);
  };

  const selectOptionInReviewAll = (question: PendingQuestion, optionValue: string) => {
    if (disabled || isResponding) return;
    onToggleOption(question.id, optionValue);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || responseDisabled || isCollapsed || isReviewAll || backgroundThread)
      return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (isInSideChatPane(target) || isEditableFocused(target)) return;
      if (
        target instanceof HTMLElement &&
        target.closest(
          '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
        )
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, backgroundThread, isCollapsed, isReviewAll, responseDisabled]);

  if (!activeQuestion) {
    return null;
  }

  const promptDirection = markdownProseDirection(
    prompt.questions
      .flatMap((question) => [
        question.header,
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ])
      .join(" "),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";

  const toggleReviewAll = () => {
    setInternalReviewAll((value) => !value);
    setJumpTargetIndex(isReviewAll ? null : questionIndex);
    onToggleReviewAll?.();
  };

  const changeCustomAnswer = (questionId: string, value: string) => {
    if (onChangeCustomAnswer === undefined) {
      setLocalCustomAnswers((existing) => ({ ...existing, [questionId]: value }));
      return;
    }
    onChangeCustomAnswer(questionId, value);
  };

  const goToQuestion = (index: number) => {
    setJumpTargetIndex(index);
    const question = prompt.questions[index];
    if (question) sections.current.get(question.id)?.scrollIntoView({ block: "nearest" });
    onGoToQuestion?.(index);
  };

  const collapseLabel = isCollapsed
    ? isReviewAll
      ? gt`Show all questions and their answers`
      : gt`Show the question and its options`
    : isReviewAll
      ? gt`Hide all questions and their answers`
      : gt`Hide the question and its options`;
  const reviewAllLabel = isReviewAll ? gt`Show one question at a time` : gt`Review all questions`;

  return (
    <Collapsible
      dir={promptDirection}
      open={!isCollapsed}
      onOpenChange={(open) => {
        setCollapsedQuestionId(open ? null : activeQuestion.id);
      }}
    >
      <CollapsibleTrigger
        render={<ComposerBanner.Row render={<button type="button" />} />}
        title={collapseLabel}
        data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
        className="px-4 py-1.5"
      >
        <ComposerBanner.Content>
          <span
            className={cn(
              "min-w-0 text-muted-foreground",
              isCollapsed ? "max-w-1/2 truncate" : "wrap-anywhere",
            )}
            dir={isReviewAll ? undefined : textDirection(activeQuestion.header)}
          >
            {isReviewAll ? gt`Review all questions` : activeQuestion.header}
          </span>
          {isCollapsed ? (
            <>
              <ComposerBanner.Separator />
              <span
                className={cn("min-w-0 flex-1 truncate text-secondary-label", questionTextAlign)}
                dir={isReviewAll ? undefined : markdownProseDirection(activeQuestion.question)}
              >
                {isReviewAll
                  ? gt`${{ answered: progress.answeredQuestionCount }}/${{ total: prompt.questions.length }} answered`
                  : activeQuestion.question}
              </span>
            </>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-0">
          {prompt.questions.length > 1 ? (
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-pressed={isReviewAll}
              aria-label={reviewAllLabel}
              title={reviewAllLabel}
              data-pending-user-input-review-all
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                toggleReviewAll();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                toggleReviewAll();
              }}
            >
              <span className="text-2xs">{isReviewAll ? gt`Wizard` : gt`Review all`}</span>
            </ComposerBanner.Dismiss>
          ) : null}
          {isReviewAll ? (
            <ComposerBanner.Count>
              {progress.answeredQuestionCount}/{prompt.questions.length}
            </ComposerBanner.Count>
          ) : prompt.questions.length > 1 ? (
            <ComposerBanner.Count>
              {questionIndex + 1}/{prompt.questions.length}
            </ComposerBanner.Count>
          ) : null}
          <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
          {prompt.dismissible ? (
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-label={gt`Dismiss question without answering`}
              title={gt`Dismiss question without answering`}
              disabled={isResponding}
              data-pending-user-input-dismiss
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
            />
          ) : null}
        </ComposerBanner.Actions>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ComposerBanner.Scroll>
          <ComposerBanner.Body className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
            {isReviewAll ? (
              <>
                <div
                  role="group"
                  aria-label={gt`Jump to question`}
                  className="-ms-2 mb-2 flex flex-wrap gap-1 sm:-ms-1.5"
                >
                  {prompt.questions.map((question, index) => {
                    const isAnswered =
                      derivePendingUserInputProgress(prompt.questions, answers, index)
                        .resolvedAnswer !== null;
                    const isTarget = (jumpTargetIndex ?? questionIndex) === index;
                    return (
                      <button
                        key={question.id}
                        type="button"
                        data-pending-user-input-jump={index}
                        aria-current={isTarget ? "step" : undefined}
                        aria-label={gt`Go to question ${{ header: question.header }}`}
                        disabled={disabled || isResponding}
                        onClick={() => goToQuestion(index)}
                        className={cn(
                          "flex max-w-48 cursor-pointer items-center gap-1.5 rounded-full border border-border/50 px-2 py-0.5 text-secondary-label outline-none transition-colors hover:bg-muted/40 focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                          isTarget && "border-primary/40 bg-accent text-foreground",
                        )}
                      >
                        <span className="tabular-nums">{index + 1}</span>
                        <span className="truncate" dir={textDirection(question.header)}>
                          {question.header}
                        </span>
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            isAnswered ? "bg-primary" : "bg-muted-foreground/40",
                          )}
                        />
                      </button>
                    );
                  })}
                </div>
                <div className="flex flex-col divide-y divide-border/40">
                  {prompt.questions.map((question, index) => {
                    const questionProgress = derivePendingUserInputProgress(
                      prompt.questions,
                      answers,
                      index,
                    );
                    return (
                      <QuestionSection
                        key={question.id}
                        question={question}
                        cwd={cwd}
                        threadRef={threadRef}
                        direction={promptDirection}
                        align={questionTextAlign}
                        disabled={disabled}
                        isResponding={isResponding}
                        selectedOptionValues={questionProgress.selectedOptionValues}
                        customAnswer={
                          onChangeCustomAnswer === undefined
                            ? (localCustomAnswers[question.id] ?? questionProgress.customAnswer)
                            : questionProgress.customAnswer
                        }
                        onSelectOption={selectOptionInReviewAll}
                        onChangeCustomAnswer={changeCustomAnswer}
                        registerSection={(node) => {
                          if (node) sections.current.set(question.id, node);
                          else sections.current.delete(question.id);
                        }}
                      />
                    );
                  })}
                </div>
              </>
            ) : (
              <QuestionSection
                question={activeQuestion}
                cwd={cwd}
                threadRef={threadRef}
                direction={promptDirection}
                align={questionTextAlign}
                disabled={disabled}
                isResponding={isResponding}
                selectedOptionValues={progress.selectedOptionValues}
                customAnswer={
                  onChangeCustomAnswer === undefined
                    ? (localCustomAnswers[activeQuestion.id] ?? progress.customAnswer)
                    : progress.customAnswer
                }
                optimisticOptionValue={
                  optimisticSingleSelect?.questionId === activeQuestion.id
                    ? optimisticSingleSelect.optionValue
                    : undefined
                }
                onSelectOption={(question, optionValue) =>
                  handleOptionSelection(question.id, optionValue)
                }
                onChangeCustomAnswer={changeCustomAnswer}
              />
            )}
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      </CollapsiblePanel>
    </Collapsible>
  );
});

const optionRowClassName =
  "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25";

function QuestionSection({
  question,
  cwd,
  threadRef,
  direction,
  align,
  disabled,
  isResponding,
  selectedOptionValues,
  customAnswer,
  optimisticOptionValue,
  onSelectOption,
  onChangeCustomAnswer,
  registerSection,
}: {
  question: PendingQuestion;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  direction: TextDirection | undefined;
  align: string;
  disabled: boolean;
  isResponding: boolean;
  selectedOptionValues: ReadonlyArray<string>;
  customAnswer: string;
  optimisticOptionValue?: string | undefined;
  onSelectOption: (question: PendingQuestion, optionValue: string) => void;
  onChangeCustomAnswer?: ((questionId: string, value: string) => void) | undefined;
  registerSection?: ((node: HTMLDivElement | null) => void) | undefined;
}) {
  const gt = useGT();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const hasCustomAnswer = customAnswer.trim().length > 0;

  return (
    <div ref={registerSection} data-pending-user-input-question={question.id} dir={direction}>
      <ChatMarkdown
        text={question.question}
        cwd={cwd}
        threadRef={threadRef}
        lineBreaks
        className={cn("pt-0.5 text-foreground/85", align)}
      />
      {/* Rows span the header row's width so the radios align with the question text and the shortcut column sits under the dismiss button. */}
      <div className="-ms-2 mt-1.5 sm:-ms-1.5">
        {question.options.map((option, index) => {
          const optionValue = option.value ?? option.label;
          const isSelected =
            optimisticOptionValue === optionValue || selectedOptionValues.includes(optionValue);
          return (
            <div key={`${question.id}:${optionValue}`}>
              <button
                type="button"
                aria-pressed={isSelected}
                disabled={disabled || isResponding}
                onClick={() => onSelectOption(question, optionValue)}
                className={cn(
                  optionRowClassName,
                  align,
                  isSelected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                  (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                  !disabled && !isResponding && "cursor-pointer",
                )}
              >
                {/* The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line. */}
                <span className="pointer-events-none flex h-5 shrink-0 items-center">
                  {question.multiSelect ? (
                    <CheckboxMark checked={isSelected} variant="contrast" />
                  ) : (
                    <OptionRadio checked={isSelected} />
                  )}
                </span>
                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <span className="text-sm font-medium" dir={textDirection(option.label)}>
                    {option.label}
                  </span>
                  {option.description && option.description !== option.label ? (
                    <span
                      className="text-secondary-label text-2xs"
                      dir={textDirection(option.description)}
                    >
                      {option.description}
                    </span>
                  ) : null}
                </div>
                {index < 9 ? (
                  <span className="flex h-5 w-7 shrink-0 items-center justify-center sm:w-6">
                    <Kbd>{index + 1}</Kbd>
                  </span>
                ) : null}
              </button>
              {option.preview ? (
                <ChatMarkdown
                  text={option.preview}
                  cwd={cwd}
                  threadRef={threadRef}
                  lineBreaks
                  className="ps-9 pe-2 pb-1.5 text-xs text-foreground/70 sm:ps-8"
                />
              ) : null}
            </div>
          );
        })}
        {question.allowCustomAnswer !== false ? (
          <div className="mt-0.5" data-pending-user-input-custom-choice={question.id}>
            <button
              type="button"
              aria-pressed={hasCustomAnswer}
              disabled={disabled || isResponding}
              onClick={() => inputRef.current?.focus()}
              className={cn(
                optionRowClassName,
                align,
                hasCustomAnswer ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                !disabled && !isResponding && "cursor-pointer",
              )}
            >
              <span className="pointer-events-none flex h-5 shrink-0 items-center">
                {question.multiSelect ? (
                  <CheckboxMark checked={hasCustomAnswer} variant="contrast" />
                ) : (
                  <OptionRadio checked={hasCustomAnswer} />
                )}
              </span>
              <span className="text-sm font-medium">{gt`Type your own answer`}</span>
            </button>
            <textarea
              ref={inputRef}
              aria-label={gt`Your answer to ${{ header: question.header }}`}
              placeholder={gt`Write your answer here`}
              rows={2}
              dir={markdownProseDirection(customAnswer)}
              value={customAnswer}
              disabled={disabled || isResponding}
              onChange={(event) => onChangeCustomAnswer?.(question.id, event.currentTarget.value)}
              className="field-sizing-content block max-h-40 min-h-10 w-full resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// Drawn with ui/radio-group's look instead of using its Radio: Radio only checks inside a
// RadioGroup, whose arrow keys select options and would trip the single-select auto-advance.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5" />
      ) : null}
    </span>
  );
}
