import { type RuntimeRequestId, type ScopedThreadRef } from "@t3tools/contracts";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useGT } from "gt-react";
import {
  memo,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { cn } from "~/lib/utils";
import { isEditableFocused } from "~/lib/editableFocus";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import ChatMarkdown from "../ChatMarkdown";

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onChangeCustomAnswer?: (questionId: string, value: string) => void;
  onAdvance: () => void;
  onPrevious?: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  /** True when this key should submit the Other field. Defaults to unmodified Enter. */
  submitOnKeyDown?: (event: KeyboardEvent) => boolean;
  attachAction?: ReactNode;
  attachmentsStrip?: ReactNode;
  onPasteFiles?: ((files: File[]) => void) | undefined;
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
  onChangeCustomAnswer,
  onAdvance,
  onPrevious,
  onDismiss,
  submitOnKeyDown,
  attachAction,
  attachmentsStrip,
  onPasteFiles,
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
      onChangeCustomAnswer={onChangeCustomAnswer}
      onAdvance={onAdvance}
      onPrevious={onPrevious}
      onDismiss={onDismiss}
      submitOnKeyDown={submitOnKeyDown}
      attachAction={attachAction}
      attachmentsStrip={attachmentsStrip}
      onPasteFiles={onPasteFiles}
    />
  );
});

function clearAutoAdvanceTimer(ref: RefObject<number | null>) {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onChangeCustomAnswer,
  onAdvance,
  onPrevious,
  onDismiss,
  submitOnKeyDown,
  attachAction,
  attachmentsStrip,
  onPasteFiles,
}: {
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onChangeCustomAnswer?: ((questionId: string, value: string) => void) | undefined;
  onAdvance: () => void;
  onPrevious?: (() => void) | undefined;
  onDismiss: (requestId: RuntimeRequestId) => void;
  submitOnKeyDown?: ((event: KeyboardEvent) => boolean) | undefined;
  attachAction?: ReactNode;
  attachmentsStrip?: ReactNode;
  onPasteFiles?: ((files: File[]) => void) | undefined;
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
  // Keep question identity stable for its shortcut listener.
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive = progress.usingCustomAnswer;
  const otherInputRef = useRef<HTMLTextAreaElement | null>(null);
  // Read before later hooks to preserve the question's compiler cache.
  const draftSelectedOptions = activeQuestion?.options.map(
    (option) =>
      !customAnswerActive && progress.selectedOptionValues.includes(option.value ?? option.label),
  );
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
    if (disabled || activeQuestion?.id === undefined) clearAutoAdvanceTimer(autoAdvanceTimerRef);
    return () => clearAutoAdvanceTimer(autoAdvanceTimerRef);
  }, [activeQuestion?.id, disabled]);

  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (disabled || isResponding) return;
    if (activeQuestion?.multiSelect) {
      onToggleOption(questionId, optionValue);
      return;
    }
    setOptimisticSingleSelect({ questionId, optionValue });
    onToggleOption(questionId, optionValue);
    clearAutoAdvanceTimer(autoAdvanceTimerRef);
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      advance();
    }, 200);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || responseDisabled || isCollapsed || backgroundThread) return;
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
      if (
        optionIndex === activeQuestion.options.length &&
        activeQuestion.allowCustomAnswer !== false
      ) {
        event.preventDefault();
        otherInputRef.current?.focus();
        return;
      }
      if (optionIndex > activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, backgroundThread, isCollapsed, responseDisabled]);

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
        title={
          isCollapsed
            ? gt`Show the question and its options`
            : gt`Hide the question and its options`
        }
        data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
        className="px-4 py-1.5"
      >
        <ComposerBanner.Content>
          <span
            className={cn(
              "min-w-0 text-muted-foreground",
              isCollapsed ? "max-w-1/2 truncate" : "wrap-anywhere",
            )}
            dir={textDirection(activeQuestion.header)}
          >
            {activeQuestion.header}
          </span>
          {isCollapsed ? (
            <>
              <ComposerBanner.Separator />
              <span
                className={cn("min-w-0 flex-1 truncate text-secondary-label", questionTextAlign)}
                dir={markdownProseDirection(activeQuestion.question)}
              >
                {activeQuestion.question}
              </span>
            </>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-0">
          {prompt.questions.length > 1 ? (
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
            <ChatMarkdown
              text={activeQuestion.question}
              cwd={cwd}
              threadRef={threadRef}
              lineBreaks
              className={cn("pt-0.5 text-foreground/85", questionTextAlign)}
            />
            {/* Rows span the header row's width so the radios align with the question text and the shortcut column sits under the dismiss button. */}
            <div className="-ms-2 mt-1.5 sm:-ms-1.5">
              {activeQuestion.options.map((option, index) => {
                const optionValue = option.value ?? option.label;
                const isOptimisticallySelected =
                  optimisticSingleSelect?.questionId === activeQuestion.id &&
                  optimisticSingleSelect.optionValue === optionValue;
                const isSelected =
                  isOptimisticallySelected || draftSelectedOptions?.[index] === true;
                const className = cn(
                  questionTextAlign,
                  "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                  isSelected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                  (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                  !disabled && !isResponding && "cursor-pointer",
                );
                // The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line.
                const content = (
                  <>
                    <span className="pointer-events-none flex h-5 shrink-0 items-center">
                      {activeQuestion.multiSelect ? (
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
                  </>
                );
                // The preview sits outside the button: it can hold links, and a click on a single-select option advances.
                return (
                  <div key={`${activeQuestion.id}:${optionValue}`}>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      disabled={disabled || isResponding}
                      onClick={() => {
                        handleOptionSelection(activeQuestion.id, optionValue);
                      }}
                      className={className}
                    >
                      {content}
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
              {activeQuestion.allowCustomAnswer !== false ? (
                <OtherAnswerField
                  questionId={activeQuestion.id}
                  value={progress.customAnswer}
                  selected={customAnswerActive}
                  disabled={disabled || isResponding}
                  shortcut={
                    activeQuestion.options.length < 9 ? activeQuestion.options.length + 1 : null
                  }
                  inputRef={otherInputRef}
                  submitOnKeyDown={submitOnKeyDown}
                  onFocus={() => {
                    clearAutoAdvanceTimer(autoAdvanceTimerRef);
                    setOptimisticSingleSelect(null);
                  }}
                  onChange={(value) => {
                    clearAutoAdvanceTimer(autoAdvanceTimerRef);
                    setOptimisticSingleSelect(null);
                    onChangeCustomAnswer?.(activeQuestion.id, value);
                  }}
                  onPasteFiles={onPasteFiles}
                  onSubmit={advance}
                />
              ) : null}
            </div>
            {attachmentsStrip}
            <div className="mt-2 flex items-center justify-between gap-2 pe-1 pb-1">
              <div className="flex items-center gap-1">{attachAction}</div>
              <div className="flex items-center gap-2">
                {questionIndex > 0 ? (
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    disabled={isResponding}
                    onClick={() => {
                      clearAutoAdvanceTimer(autoAdvanceTimerRef);
                      setOptimisticSingleSelect(null);
                      onPrevious?.();
                    }}
                  >
                    {gt`Previous`}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  type="button"
                  disabled={
                    responseDisabled ||
                    (progress.isLastQuestion ? !progress.isComplete : !progress.canAdvance)
                  }
                  onClick={advance}
                >
                  {isResponding
                    ? gt`Submitting...`
                    : progress.isLastQuestion
                      ? questionIndex > 0
                        ? gt`Submit answers`
                        : gt`Submit answer`
                      : gt`Next question`}
                </Button>
              </div>
            </div>
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      </CollapsiblePanel>
    </Collapsible>
  );
});

function syncOtherAnswerHeight(element: HTMLTextAreaElement) {
  const borderHeight = element.offsetHeight - element.clientHeight;
  element.style.overflowY = "hidden";
  element.style.height = "0px";
  element.style.height = `${element.scrollHeight + borderHeight}px`;
  if (element.scrollHeight > element.clientHeight) {
    element.style.overflowY = "auto";
  }
}

function OtherAnswerField({
  questionId,
  value,
  selected,
  disabled,
  shortcut,
  inputRef,
  submitOnKeyDown,
  onFocus,
  onChange,
  onPasteFiles,
  onSubmit,
}: {
  questionId: string;
  value: string;
  selected: boolean;
  disabled: boolean;
  shortcut: number | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  submitOnKeyDown?: ((event: KeyboardEvent) => boolean) | undefined;
  onFocus?: (() => void) | undefined;
  onChange: (value: string) => void;
  onPasteFiles?: ((files: File[]) => void) | undefined;
  onSubmit: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className={cn(
        "flex w-full items-start gap-2.5 rounded-md py-1.5 ps-2 sm:ps-1.5",
        selected ? "text-foreground" : "text-foreground/70",
        disabled && "opacity-50",
      )}
    >
      <span className="pointer-events-none flex h-8 shrink-0 items-center">
        <OptionRadio checked={selected} />
      </span>
      <textarea
        ref={(element) => {
          inputRef.current = element;
          if (!element) return;
          syncOtherAnswerHeight(element);
        }}
        data-pending-user-input-other={questionId}
        value={value}
        disabled={disabled}
        rows={1}
        placeholder={gt`Other`}
        aria-label={gt`Other`}
        className="max-h-40 min-h-8 min-w-0 flex-1 resize-none rounded-lg border border-input bg-background px-2.5 py-1.5 text-sm text-foreground outline-none placeholder:text-placeholder focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/30 disabled:cursor-not-allowed"
        onFocus={() => {
          onFocus?.();
          if (!selected && value.trim().length > 0) onChange(value);
        }}
        onChange={(event) => {
          const element = event.currentTarget;
          syncOtherAnswerHeight(element);
          onChange(element.value);
        }}
        onPaste={(event) => {
          if (!onPasteFiles || disabled) return;
          const files = Array.from(event.clipboardData?.files ?? []);
          if (files.length === 0) return;
          const plainText = event.clipboardData?.getData("text/plain") ?? "";
          if (plainText.length === 0) {
            event.preventDefault();
          }
          onPasteFiles(files);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          const submits =
            submitOnKeyDown?.(event.nativeEvent) ??
            (event.key === "Enter" &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey);
          if (!submits) return;
          event.preventDefault();
          onSubmit();
        }}
      />
      {shortcut !== null ? (
        <span className="flex h-8 w-7 shrink-0 items-center justify-center sm:w-6">
          <Kbd>{shortcut}</Kbd>
        </span>
      ) : null}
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
