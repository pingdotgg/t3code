import {
  memo,
  useEffect,
  useState,
  type ComponentProps,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronLeftIcon,
  CornerUpRightIcon,
  ListPlusIcon,
  Minimize2Icon,
  PlayIcon,
} from "lucide-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import type { MessageResolver } from "~/i18n/messages";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn, isMacPlatform } from "~/lib/utils";
import { useShortcutModifierSelector } from "../../shortcutModifierState";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  alternateComposerDispatchAction,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";

interface PendingActionState {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
}

interface ComposerPrimaryActionsProps {
  /** Footer controls (dictation) that always sit right before the primary button. */
  children?: ReactNode;
  compact: boolean;
  canOperateThread: boolean;
  pendingAction: PendingActionState | null;
  isRunning: boolean;
  canInterrupt: boolean;
  runId?: string | null;
  followUpBehavior?: "queue" | "steer";
  canSteer?: boolean;
  alternateShortcutLabel?: string | null;
  /** Dictation is running; Send finishes it and submits once the transcript lands. */
  voiceInputActive?: boolean;
  isSendBusy: boolean;
  /** A send is armed and waiting for its attachments to finish preparing or uploading. */
  isSendHeld?: boolean;
  sendDisabledReason: string | null;
  isEnvironmentUnavailable: boolean;
  isPreparingWorktree: boolean;
  hasSendableContent: boolean;
  canResume?: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  isEditingQueuedMessage?: boolean;
  /** The dictation mic: a slot in the send and stop pill, a quiet icon before the other actions. */
  renderSpeechAction?: ((inPill: boolean) => ReactNode) | undefined;
  onSubmitMessage?: MouseEventHandler<HTMLButtonElement>;
  onResume?: () => void;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void;
  compactBeforeSendTokens?: number | null;
  keepFullHistory?: boolean;
  onToggleKeepFullHistory?: () => void;
}

const formatPendingPrimaryActionLabel = (
  input: {
    compact: boolean;
    isLastQuestion: boolean;
    isResponding: boolean;
    questionIndex: number;
  },
  resolve: MessageResolver,
) => {
  if (input.isResponding) {
    return resolve(msg("Submitting..."));
  }
  if (input.compact) {
    return input.isLastQuestion
      ? resolve(msg({ context: "verb, submits answers" })`Submit`)
      : resolve(msg({ context: "button that goes to the next question" })`Next`);
  }
  if (!input.isLastQuestion) {
    return resolve(msg("Next question"));
  }
  return input.questionIndex > 0 ? resolve(msg("Submit answers")) : resolve(msg("Submit answer"));
};

const STOP_PENDING_MAX_MS = 10_000;
// The action that takes Stop's place ignores clicks this long, so repeat Stop clicks can't resume.
const STOP_LANDED_CLICK_GUARD_MS = 500;

// The pending-question Submit action shares the send button's message-action pill,
// so it is a composer-owned button rather than a restyled Button.
const messageActionPillClassName =
  "relative isolate inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-control before:pointer-events-none before:absolute before:inset-0 before:-z-1 before:rounded-[inherit] before:surface-lit font-medium text-base text-primary-foreground outline-none hover:before:surface-lit-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 disabled:shadow-none sm:text-sm";

// The mic + send pill: light gray in light mode, black in dark mode.
const COMPOSER_PILL_CLASS_NAME =
  "relative isolate inline-flex h-8 shrink-0 items-center rounded-composer-pill surface-pill";

// One 32px button slot inside the pill (send, stop, and later the mic), concentric
// with the pill inside its 1px rim.
// An icon button inside the pill, shared by send and the pane thumbnail's mock composer.
export const COMPOSER_PILL_BUTTON_CLASS_NAME =
  "relative isolate flex h-full items-center justify-center gap-1 overflow-hidden rounded-composer-pill-button text-foreground outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring enabled:cursor-pointer enabled:hover:bg-foreground/8 disabled:pointer-events-none disabled:opacity-64 [&_svg]:pointer-events-none";

const COMPOSER_PILL_SLOT_CLASS_NAME =
  "relative isolate flex h-full shrink-0 items-center justify-center rounded-composer-pill-button outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring enabled:cursor-pointer enabled:hover:bg-foreground/8 disabled:opacity-64 [&_svg]:pointer-events-none";

/** A labeled primary action on the message-action pill; callers add height, padding and split edges. */
function MessageActionPill({ className, type = "button", ...props }: ComponentProps<"button">) {
  return <button type={type} className={cn(messageActionPillClassName, className)} {...props} />;
}

function ComposerPillButton({ className, type = "button", ...props }: ComponentProps<"button">) {
  return (
    <button type={type} className={cn(COMPOSER_PILL_BUTTON_CLASS_NAME, className)} {...props} />
  );
}

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

type StopPhase = "pending" | "timedOut" | "landed" | null;

function useStopPhase(input: {
  runId: string | null;
  canInterrupt: boolean;
  canOperateThread: boolean;
}) {
  const { runId, canInterrupt, canOperateThread } = input;
  const [stopPhase, setStopPhase] = useState<StopPhase>(null);
  const [stopRunId, setStopRunId] = useState(runId);
  if (runId !== null && stopRunId !== runId) {
    setStopRunId(runId);
    setStopPhase(null);
  } else if (canOperateThread) {
    // Losing permission also clears canInterrupt; it does not acknowledge the stop.
    if ((stopPhase === "pending" || stopPhase === "timedOut") && !canInterrupt)
      setStopPhase("landed");
    else if (stopPhase === "landed" && canInterrupt) setStopPhase(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timers that re-enable an unsettled Stop and end the landed click guard
  useEffect(() => {
    if (stopPhase === "pending") {
      const timeout = setTimeout(() => setStopPhase("timedOut"), STOP_PENDING_MAX_MS);
      return () => clearTimeout(timeout);
    }
    if (stopPhase === "landed") {
      const timeout = setTimeout(() => setStopPhase(null), STOP_LANDED_CLICK_GUARD_MS);
      return () => clearTimeout(timeout);
    }
  }, [stopPhase]);
  return [stopPhase, setStopPhase] as const;
}

interface StopGenerationSlotProps {
  stopPhase: StopPhase;
  canOperateThread: boolean;
  insidePendingAction: boolean;
  preserveComposerFocusOnPointerDown: boolean;
  onStopRequested: () => void;
  onInterrupt: () => void;
}

/** The stop square; it sits in its own pill or at the end of the send pill. */
function StopGenerationSlot({
  stopPhase,
  canOperateThread,
  insidePendingAction,
  preserveComposerFocusOnPointerDown,
  onStopRequested,
  onInterrupt,
}: StopGenerationSlotProps) {
  const gt = useGT();
  const isStopDisabled = stopPhase === "pending";
  const stopLabel = stopPhase === "pending" ? gt`Stopping` : gt`Stop generation`;
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          className={cn(COMPOSER_PILL_SLOT_CLASS_NAME, "w-8", insidePendingAction && "sm:w-6.5")}
          onPointerDown={preserveComposerFocusOnPointerDown ? preventPointerFocus : undefined}
          disabled={!canOperateThread || isStopDisabled}
          onClick={() => {
            if (!canOperateThread || isStopDisabled) return;
            onStopRequested();
            onInterrupt();
          }}
          aria-label={stopLabel}
        />
      }
      label={
        stopPhase === "pending"
          ? gt`Stopping…`
          : gt({ context: "verb, stops the running agent" })`Interrupt`
      }
    >
      <span aria-hidden className="size-2.5 rounded-xs bg-error-foreground" />
    </SharedTooltipTrigger>
  );
}

function StopGenerationButton({
  leading = null,
  ...props
}: StopGenerationSlotProps & {
  /** The dictation mic slot that shares the pill. */
  leading?: ReactNode;
}) {
  return (
    <ComposerSendPill className={cn(props.insidePendingAction && "sm:h-7")}>
      {leading}
      <StopGenerationSlot {...props} />
    </ComposerSendPill>
  );
}

/** The collapsed mobile composer's Stop, shown in place of `children` while a turn can be stopped. */
export function CollapsedComposerStopAction({
  children,
  canOperateThread,
  canInterrupt,
  runId,
  hasSendableContent,
  isEditingQueuedMessage,
  onInterrupt,
}: {
  children: ReactNode;
  canOperateThread: boolean;
  canInterrupt: boolean;
  runId: string | null;
  hasSendableContent: boolean;
  isEditingQueuedMessage: boolean;
  onInterrupt: () => void;
}) {
  const [stopPhase, setStopPhase] = useStopPhase({ runId, canInterrupt, canOperateThread });
  const guardLandedClick: MouseEventHandler = (event) => {
    if (stopPhase === "landed") event.stopPropagation();
  };
  if (
    !(canInterrupt || stopPhase === "pending" || stopPhase === "timedOut") ||
    hasSendableContent ||
    isEditingQueuedMessage
  ) {
    return (
      <span className="contents" onClickCapture={guardLandedClick}>
        {children}
      </span>
    );
  }
  return (
    <span
      data-chat-composer-transition-actions="true"
      data-chat-composer-collapsed-controls="true"
      className="flex shrink-0"
    >
      <StopGenerationButton
        stopPhase={stopPhase}
        canOperateThread={canOperateThread}
        insidePendingAction={false}
        preserveComposerFocusOnPointerDown
        onStopRequested={() => setStopPhase("pending")}
        onInterrupt={onInterrupt}
      />
    </span>
  );
}

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  children,
  compact,
  canOperateThread,
  pendingAction,
  isRunning,
  canInterrupt,
  runId = null,
  followUpBehavior = "steer",
  canSteer = true,
  alternateShortcutLabel = null,
  voiceInputActive = false,
  isSendBusy,
  isSendHeld = false,
  sendDisabledReason,
  isEnvironmentUnavailable,
  isPreparingWorktree,
  hasSendableContent,
  canResume = false,
  preserveComposerFocusOnPointerDown = false,
  isEditingQueuedMessage = false,
  renderSpeechAction,
  onSubmitMessage,
  onResume,
  onPreviousPendingQuestion,
  onInterrupt,
  compactBeforeSendTokens = null,
  keepFullHistory = false,
  onToggleKeepFullHistory,
}: ComposerPrimaryActionsProps) {
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const [stopPhase, setStopPhase] = useStopPhase({ runId, canInterrupt, canOperateThread });
  const pointerFocusProps = preserveComposerFocusOnPointerDown
    ? { onPointerDown: preventPointerFocus }
    : undefined;
  const isQueuing = useShortcutModifierSelector(
    (shortcutModifiers) =>
      !isEditingQueuedMessage &&
      resolveComposerDispatchMode({
        running: isRunning,
        activeTurnDefault: followUpBehavior,
        canSteer,
        alternateModifier: isMacPlatform(navigator.platform)
          ? shortcutModifiers.metaKey
          : shortcutModifiers.ctrlKey,
      }) === "queue",
  );
  const alternateAction = alternateComposerDispatchAction(followUpBehavior);
  const isSendDisabled = !canOperateThread || sendDisabledReason !== null;

  // The stop square sits in the same pill as send, so the pill never changes shape.
  const renderStopGenerationButton = (insidePendingAction: boolean) => (
    <StopGenerationButton
      key="interrupt"
      stopPhase={stopPhase}
      canOperateThread={canOperateThread}
      insidePendingAction={insidePendingAction}
      preserveComposerFocusOnPointerDown={preserveComposerFocusOnPointerDown}
      onStopRequested={() => setStopPhase("pending")}
      onInterrupt={onInterrupt}
      leading={insidePendingAction ? null : renderSpeechAction?.(true)}
    />
  );

  if (pendingAction) {
    return (
      <div className={cn("flex items-center justify-end", compact ? "gap-1.5" : "gap-2")}>
        {renderSpeechAction?.(false)}
        {pendingAction.questionIndex > 0 ? (
          compact ? (
            <Button
              size="icon-sm"
              variant="secondary"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
              aria-label={gt`Previous question`}
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
            >
              {gt({ context: "button that goes to the previous question" })`Previous`}
            </Button>
          )
        ) : null}
        {children}
        <MessageActionPill
          type="submit"
          className={cn("h-8 sm:h-7", compact ? "px-3" : "px-4")}
          {...pointerFocusProps}
          onClick={(event) => {
            if (stopPhase === "landed") event.preventDefault();
          }}
          disabled={
            !canOperateThread ||
            isEnvironmentUnavailable ||
            isSendDisabled ||
            pendingAction.isResponding ||
            (!voiceInputActive &&
              (pendingAction.isLastQuestion
                ? !pendingAction.isComplete
                : !pendingAction.canAdvance))
          }
        >
          {formatPendingPrimaryActionLabel(
            {
              compact,
              isLastQuestion: pendingAction.isLastQuestion,
              isResponding: pendingAction.isResponding,
              questionIndex: pendingAction.questionIndex,
            },
            m,
          )}
        </MessageActionPill>
        {canInterrupt || stopPhase === "pending" || stopPhase === "timedOut"
          ? renderStopGenerationButton(true)
          : null}
      </div>
    );
  }

  if (
    (canInterrupt || stopPhase === "pending" || stopPhase === "timedOut") &&
    !hasSendableContent &&
    !isEditingQueuedMessage &&
    !isSendHeld
  ) {
    return (
      <>
        {children}
        {renderStopGenerationButton(false)}
      </>
    );
  }

  const showResume = canResume && !hasSendableContent && !isEditingQueuedMessage;

  const compactTokens =
    compactBeforeSendTokens !== null && !showResume && !isEditingQueuedMessage
      ? formatContextWindowTokens(compactBeforeSendTokens, formattingLocale)
      : null;
  const compactsBeforeSend = compactTokens !== null && !keepFullHistory;

  const submitLabel = showResume
    ? gt`Resume thread`
    : isEditingQueuedMessage
      ? gt`Update queued message`
      : compactsBeforeSend
        ? gt`Compact and send`
        : isQueuing
          ? gt`Queue message`
          : isRunning
            ? gt`Steer message`
            : gt`Submit message`;
  const submitStatus = isEnvironmentUnavailable
    ? gt`Environment disconnected`
    : isSendHeld
      ? gt`Sending when ready`
      : (sendDisabledReason ??
        (isPreparingWorktree
          ? gt`Preparing worktree`
          : isSendBusy
            ? isEditingQueuedMessage
              ? gt`Updating queued message`
              : gt`Submitting message`
            : null));
  const modifier = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  const dispatchTooltip =
    alternateAction === "queue"
      ? alternateShortcutLabel
        ? gt`Click to steer, ${{ modifier }}-click or ${{ shortcut: alternateShortcutLabel }} to queue`
        : gt`Click to steer, ${{ modifier }}-click to queue`
      : alternateShortcutLabel
        ? gt`Click to queue, ${{ modifier }}-click or ${{ shortcut: alternateShortcutLabel }} to steer`
        : gt`Click to queue, ${{ modifier }}-click to steer`;
  const submitTooltip =
    submitStatus ??
    (compactsBeforeSend
      ? gt`Summarize ${{ tokens: compactTokens }} tokens of history, then send`
      : isRunning && !isEditingQueuedMessage && canSteer
        ? dispatchTooltip
        : submitLabel);

  const isBusyOrHeld = isSendBusy || isSendHeld;
  const sendButton = (
    <ComposerPillButton
      type={showResume ? "button" : "submit"}
      className="w-8"
      {...pointerFocusProps}
      onClick={(event) => {
        if (stopPhase === "landed") {
          event.preventDefault();
          return;
        }
        if (showResume) onResume?.();
        else onSubmitMessage?.(event);
      }}
      disabled={
        isBusyOrHeld ||
        isSendDisabled ||
        isEnvironmentUnavailable ||
        (!hasSendableContent && !showResume)
      }
      aria-label={submitStatus ?? submitLabel}
      aria-busy={isBusyOrHeld || undefined}
    >
      {isBusyOrHeld ? (
        <Spinner size="sm" aria-hidden="true" />
      ) : showResume ? (
        <PlayIcon className="size-4 fill-current" aria-hidden="true" />
      ) : isEditingQueuedMessage ? (
        <CheckIcon className="size-3.5" aria-hidden="true" />
      ) : isQueuing ? (
        <ListPlusIcon className="size-3.5" aria-hidden="true" />
      ) : isRunning ? (
        <CornerUpRightIcon className="size-3.5" aria-hidden="true" />
      ) : (
        <ArrowUpIcon className="size-3.5" aria-hidden="true" />
      )}
    </ComposerPillButton>
  );

  const submit = (
    <ComposerSendPill>
      {compactTokens !== null ? (
        <SharedTooltipTrigger
          render={
            <ComposerPillButton
              className="gap-1.5 px-2.5 text-label tabular-nums after:pointer-events-none after:absolute after:inset-y-2 after:right-0 after:w-px after:bg-current after:opacity-16"
              {...pointerFocusProps}
              aria-pressed={!keepFullHistory}
              aria-label={gt`Compact ${{ tokens: compactTokens }} tokens of history before sending`}
              disabled={!canOperateThread}
              onClick={onToggleKeepFullHistory}
            />
          }
          label={
            <>
              <div>{gt`Compact ${{ tokens: compactTokens }} tokens`}</div>
              <div>
                {keepFullHistory
                  ? gt`Next send keeps all ${{ tokens: compactTokens }} tokens.`
                  : gt`Next send compacts ${{ tokens: compactTokens }} tokens first.`}
              </div>
              <div>
                {keepFullHistory ? gt`Click to compact first` : gt`Click to keep full history`}
              </div>
            </>
          }
        >
          <Minimize2Icon aria-hidden="true" className="size-3.5" />
          <span className={cn(keepFullHistory && "line-through")}>{compactTokens}</span>
        </SharedTooltipTrigger>
      ) : null}
      {renderSpeechAction?.(true)}
      <Tooltip>
        {/* A span trigger keeps the tooltip reachable while send is disabled. */}
        <TooltipTrigger render={<span className="flex h-full" />}>{sendButton}</TooltipTrigger>
        <TooltipPopup>{submitTooltip}</TooltipPopup>
      </Tooltip>
      {/* Keep the clicked stop at the right edge of the same pill when typing changes the action. */}
      {stopPhase === "pending" || stopPhase === "timedOut" ? (
        <StopGenerationSlot
          stopPhase={stopPhase}
          canOperateThread={canOperateThread}
          insidePendingAction={false}
          preserveComposerFocusOnPointerDown={preserveComposerFocusOnPointerDown}
          onStopRequested={() => setStopPhase("pending")}
          onInterrupt={onInterrupt}
        />
      ) : null}
    </ComposerSendPill>
  );
  return (
    <>
      {children}
      {submit}
    </>
  );
});

/**
 * The mic + send pill. Send and stop render inside it, and dictation's mic
 * joins as a sibling slot before them, so the pill keeps one shape in every state.
 */
export function ComposerSendPill({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <span data-composer-send-pill="true" className={cn(COMPOSER_PILL_CLASS_NAME, className)}>
      {children}
    </span>
  );
}

// A 32px button slot of the send pill for the dictation mic and the collapsed row's send.
export const COMPOSER_PILL_SLOT_BUTTON_CLASS_NAME =
  "relative isolate flex h-full w-8 items-center justify-center overflow-hidden rounded-md text-foreground outline-none transition-colors duration-150 enabled:cursor-pointer enabled:hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 [&_svg]:pointer-events-none";
export const COMPOSER_PILL_SLOT_BUTTON_UNAVAILABLE_CLASS_NAME = cn(
  COMPOSER_PILL_SLOT_BUTTON_CLASS_NAME,
  "opacity-64 enabled:cursor-default enabled:hover:bg-transparent",
);
// The mic while dictation runs: a held fill marks the slot as on, beside its changed glyph.
export const COMPOSER_PILL_SLOT_BUTTON_ACTIVE_CLASS_NAME = cn(
  COMPOSER_PILL_SLOT_BUTTON_CLASS_NAME,
  "bg-foreground/12 enabled:hover:bg-foreground/16",
);
