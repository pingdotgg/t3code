import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { markdownFieldsDirection, textDirection } from "~/textDirection";
import { useGT } from "gt-react";
import { MessageCircleQuestionMarkIcon, XIcon } from "lucide-react";
import {
  memo,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { BackgroundThreadContext } from "./backgroundThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { CheckboxMark } from "../ui/checkbox";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { cn, isMacPlatform } from "~/lib/utils";
import { isEditableFocused } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import { StatusDockCard } from "./StatusDockCard";
import ChatMarkdown from "../ChatMarkdown";

/** What fits across the card beside each option's shortcut. */
const SIDE_BY_SIDE_MAX_CHARACTERS = 36;

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  /** False when the option could not be taken; the panel then neither selects nor advances. */
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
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
}: {
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
}) {
  const gt = useGT();
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const questionTextId = useId();
  const advance = useStableCallback(onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionValue: string;
  } | null>(null);
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  // Keep question identity stable for its shortcut listener.
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive = progress.customAnswer.trim().length > 0;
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
    const clearAutoAdvance = () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
    if (disabled || activeQuestion?.id === undefined) clearAutoAdvance();
    return clearAutoAdvance;
  }, [activeQuestion?.id, disabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- typing replaces the picked option, so it stops that option's auto-advance timer
  useEffect(() => {
    if (progress.customAnswer.length === 0 || autoAdvanceTimerRef.current === null) return;
    window.clearTimeout(autoAdvanceTimerRef.current);
    autoAdvanceTimerRef.current = null;
  }, [progress.customAnswer]);

  // The panel's own window: a thread pop-out has its own keys and focus.
  const ownerDocument = useOwnerWindow().document;

  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (disabled || isResponding) return;
    if (activeQuestion?.multiSelect) {
      onToggleOption(questionId, optionValue);
      return;
    }
    if (!onToggleOption(questionId, optionValue)) return;
    setOptimisticSingleSelect({ questionId, optionValue });
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      const hadFocus = optionsRef.current?.contains(ownerDocument.activeElement) ?? false;
      flushSync(advance);
      // The next question's options replace the focused one, so focus would fall to <body>.
      const options = optionsRef.current;
      if (!hadFocus || !options || options.contains(ownerDocument.activeElement)) return;
      (
        options.querySelector<HTMLElement>('[aria-pressed="true"]') ??
        options.querySelector<HTMLElement>("button")
      )?.focus();
    }, 200);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);
  const shortcutOptionCount =
    activeQuestion && !responseDisabled && !isCollapsed && !backgroundThread
      ? Math.min(activeQuestion.options.length, 9)
      : 0;
  const answerBoxFocused = useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(ownerDocument, onChange),
    () => isComposerEditorElement(ownerDocument.activeElement),
  );
  const shortcutBadgePrefix =
    shortcutOptionCount > 0 && answerBoxFocused
      ? isMacPlatform(navigator.platform)
        ? "⌥"
        : "Alt+"
      : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || shortcutOptionCount === 0) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (isInSideChatPane(target)) return;
      // Focus starts in the answer box, where a bare digit types, so a modifier selects there.
      let digit: number;
      if (isComposerEditorElement(target)) {
        digit = answerBoxShortcutDigit(event);
      } else {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (isEditableFocused(target)) return;
        if (
          target instanceof HTMLElement &&
          target.closest(
            '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
          )
        ) {
          return;
        }
        digit = Number.parseInt(event.key, 10);
      }
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    ownerDocument.addEventListener("keydown", handler);
    return () => ownerDocument.removeEventListener("keydown", handler);
  }, [activeQuestion, shortcutOptionCount, ownerDocument]);

  if (!activeQuestion) {
    return null;
  }

  // Two or three short answers sit side by side; anything longer or with notes is a list.
  const asButtons =
    !activeQuestion.multiSelect &&
    activeQuestion.options.length > 1 &&
    activeQuestion.options.length <= 3 &&
    activeQuestion.options.every(
      (option) => !option.preview && (!option.description || option.description === option.label),
    ) &&
    activeQuestion.options.every(
      (option) =>
        option.label.length * activeQuestion.options.length <= SIDE_BY_SIDE_MAX_CHARACTERS,
    );
  const promptDirection = markdownFieldsDirection(
    prompt.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";

  return (
    <StatusDockCard
      dir={promptDirection}
      open={!isCollapsed}
      wide={!asButtons}
      data-pending-user-input-options={shortcutOptionCount > 0 ? shortcutOptionCount : undefined}
      onOpenChange={(open) => {
        setCollapsedQuestionId(open ? null : activeQuestion.id);
      }}
      icon={<MessageCircleQuestionMarkIcon aria-hidden className="text-warning" />}
      label={gt`Question waiting`}
      position={
        prompt.questions.length > 1 ? `${questionIndex + 1}/${prompt.questions.length}` : null
      }
      toggleTitle={
        isCollapsed ? gt`Show the question and its options` : gt`Hide the question and its options`
      }
      actions={
        prompt.dismissible ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Dismiss question without answering`}
            title={gt`Dismiss question without answering`}
            disabled={isResponding}
            data-pending-user-input-dismiss
            onClick={() => onDismiss(prompt.requestId)}
          >
            <XIcon />
          </Button>
        ) : null
      }
    >
      {/* A new question starts at the top, not at the previous question's scroll offset. */}
      <ComposerBanner.ScrollGroup key={activeQuestion.id}>
        {/* The options get their room first. A longer question shrinks to this height, at most half of the group, and scrolls; `basis-[content]` keeps a shorter one at its own. */}
        <div className="flex h-[min(5rem,20dvh)] shrink-999 basis-[content] flex-col">
          <ComposerBanner.Scroll className="flex flex-col">
            <div className="px-4.5 pt-4 text-sm wrap-anywhere">
              {activeQuestion.header ? (
                <p
                  className={cn("text-xs text-muted-foreground", questionTextAlign)}
                  dir={textDirection(activeQuestion.header)}
                >
                  {activeQuestion.header}
                </p>
              ) : null}
              <div id={questionTextId}>
                <ChatMarkdown
                  text={activeQuestion.question}
                  cwd={cwd}
                  threadRef={threadRef}
                  lineBreaks
                  className={cn("pt-0.5 text-foreground/85", questionTextAlign)}
                />
              </div>
            </div>
          </ComposerBanner.Scroll>
        </div>
        <ComposerBanner.Scroll className="flex flex-col">
          <div
            ref={optionsRef}
            role="group"
            aria-labelledby={questionTextId}
            className={cn("px-3 pt-2.5 pb-3 text-sm wrap-anywhere", asButtons && "flex gap-1.5")}
          >
            {activeQuestion.options.map((option, index) => {
              const optionValue = option.value ?? option.label;
              const isOptimisticallySelected =
                optimisticSingleSelect?.questionId === activeQuestion.id &&
                optimisticSingleSelect.optionValue === optionValue;
              const isSelected = isOptimisticallySelected || draftSelectedOptions?.[index] === true;
              const className = cn(
                "group flex w-full gap-2.5 rounded-lg px-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                asButtons
                  ? "h-8 items-center justify-center bg-foreground/6 hover:bg-foreground/10"
                  : cn(questionTextAlign, "items-start py-1.5 hover:bg-foreground/4"),
                isSelected ? "text-foreground" : "text-foreground/80",
                asButtons && isSelected && "bg-foreground/14",
                (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                !disabled && !isResponding && "cursor-pointer",
              );
              // The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line.
              const content = (
                <>
                  {asButtons ? null : (
                    <span className="pointer-events-none flex h-5 shrink-0 items-center">
                      {activeQuestion.multiSelect ? (
                        <CheckboxMark checked={isSelected} />
                      ) : (
                        <OptionRadio checked={isSelected} />
                      )}
                    </span>
                  )}
                  <div className={cn("flex min-w-0 flex-col gap-0.5", !asButtons && "flex-1")}>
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
                    <span
                      className={cn(
                        "flex h-5 shrink-0 items-center justify-end",
                        !asButtons && "min-w-7 sm:min-w-6",
                      )}
                    >
                      <Kbd>{`${shortcutBadgePrefix}${index + 1}`}</Kbd>
                    </span>
                  ) : null}
                </>
              );
              // The preview sits outside the button: it can hold links, and a click on a single-select option advances.
              return (
                <div key={`${activeQuestion.id}:${optionValue}`} className="min-w-0 flex-1">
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
          </div>
        </ComposerBanner.Scroll>
      </ComposerBanner.ScrollGroup>
    </StatusDockCard>
  );
});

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
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}

function isComposerEditorElement(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !isInSideChatPane(target) &&
    target.closest('[data-testid="composer-editor"]') !== null
  );
}

function subscribeToDocumentFocus(doc: Document, onChange: () => void) {
  doc.addEventListener("focusin", onChange);
  doc.addEventListener("focusout", onChange);
  return () => {
    doc.removeEventListener("focusin", onChange);
    doc.removeEventListener("focusout", onChange);
  };
}

// Option+digit, plus Control+digit on macOS; the digit comes from event.code. Numpad is excluded
// (Alt+numpad enters character codes on Windows). On macOS, Option+digit that types printable
// ASCII (UK `#`, German `[`) keeps typing; AZERTY Alt+Digit1 reports `&` off macOS and still picks.
function answerBoxShortcutDigit(event: globalThis.KeyboardEvent): number {
  if (event.metaKey || event.shiftKey) return Number.NaN;
  const isMac = isMacPlatform(navigator.platform);
  const optionDigit = event.altKey && !event.ctrlKey;
  const controlDigit = event.ctrlKey && !event.altKey && isMac;
  if (!optionDigit && !controlDigit) return Number.NaN;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(event.key)) return Number.NaN;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : Number.NaN;
}
