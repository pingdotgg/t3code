import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { markdownFieldsDirection, markdownProseDirection, textDirection } from "~/textDirection";
import { useGT } from "gt-react";
import {
  type CSSProperties,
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { cn, isMacPlatform } from "~/lib/utils";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import { useChatCanvas } from "./ChatCanvasContext";
import { ESCAPE_LAYER_SELECTOR } from "./composerFocusRedirect";
import ChatMarkdown from "../ChatMarkdown";

interface PendingUserInputPanelProps {
  embedded?: boolean;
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
  embedded = false,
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
      embedded={embedded}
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
  embedded,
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
  embedded: boolean;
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
  const canvasHeight = useChatCanvas()?.container.height ?? 0;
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
    if (responseDisabled || activeQuestion?.id === undefined) clearAutoAdvance();
    return clearAutoAdvance;
  }, [activeQuestion?.id, responseDisabled]);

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
          isElementOfAnyWindow(target) &&
          target.closest(
            '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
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
      if (ownerDocument.querySelector(ESCAPE_LAYER_SELECTOR) !== null) return;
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

  const promptDirection = markdownFieldsDirection(
    prompt.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";

  return (
    <Collapsible
      dir={promptDirection}
      open={!isCollapsed}
      data-pending-user-input-options={shortcutOptionCount > 0 ? shortcutOptionCount : undefined}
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
        {/* A new question starts at the top, not at the previous question's scroll offset. */}
        {/* Alone above the composer, a question may use the chat pane's height less a full-height
            composer. Under approvals or another notice it keeps the shared limit, or the stack
            would pass the top of the pane. */}
        <ComposerBanner.ScrollGroup
          key={activeQuestion.id}
          className="max-h-[max(min(24rem,40dvh),calc(var(--chat-canvas-height)-22rem))] group-has-[[data-child-thread-approvals],[data-composer-banner-stack]]/composer-stack:max-h-[min(24rem,40dvh)]"
          style={{ "--chat-canvas-height": `${canvasHeight}px` } as CSSProperties}
        >
          {/* The options get their room first. A longer question shrinks to this height, at most half of the group, and scrolls; `basis-[content]` keeps a shorter one at its own. */}
          <div className="flex h-[min(5rem,20dvh)] shrink-999 basis-[content] flex-col">
            <ComposerBanner.Scroll className="flex max-h-none flex-col">
              <ComposerBanner.Body
                id={questionTextId}
                className="ps-6 pe-4 wrap-anywhere sm:ps-5.5"
              >
                <ChatMarkdown
                  text={activeQuestion.question}
                  cwd={cwd}
                  threadRef={threadRef}
                  lineBreaks
                  className={cn("pt-0.5 text-foreground/85", questionTextAlign)}
                />
              </ComposerBanner.Body>
            </ComposerBanner.Scroll>
          </div>
          <ComposerBanner.Scroll className="flex max-h-none flex-col">
            <ComposerBanner.Body className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
              {/* Rows span the header row's width so the radios align with the question text and the shortcut column sits under the dismiss button. */}
              <div
                ref={optionsRef}
                role="group"
                aria-labelledby={questionTextId}
                className="-ms-2 mt-1.5 sm:-ms-1.5"
              >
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
                          <CheckboxMark checked={isSelected} />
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
                      {/* Not `shortcutOptionCount`: it also drops to 0 while responding or under Settings, which would rewrap the rows. */}
                      {index < 9 && !embedded ? (
                        <span className="flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6">
                          <Kbd>{`${shortcutBadgePrefix}${index + 1}`}</Kbd>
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
              </div>
            </ComposerBanner.Body>
          </ComposerBanner.Scroll>
        </ComposerBanner.ScrollGroup>
      </CollapsiblePanel>
    </Collapsible>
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
    isElementOfAnyWindow(target) &&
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
