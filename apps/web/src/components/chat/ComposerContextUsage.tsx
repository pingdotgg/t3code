import { useGT, useLocale, useMessages } from "gt-react";
import { Minimize2Icon } from "lucide-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  deriveContextWindowDisplay,
  type ContextWindowDisplay,
} from "@t3tools/client-runtime/state/context-window";
import {
  contextWindowCopy,
  contextWindowGauge,
  contextWindowPopoverCopy,
  type ContextWindowGauge,
  type ContextWindowTone,
} from "@t3tools/client-runtime/state/context-window-copy";
import type { ModelSelection, ScopedThreadRef } from "@t3tools/contracts";

import { cn } from "../../lib/utils";
import {
  useQuietThreadProjection,
  useQuietThreadShellSelector,
  useThreadHistory,
} from "../../state/entities";
import { hasCompactableConversation } from "../ChatView.logic";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";
import { useFreshSessionArmed } from "./freshSessionArms";
import { useComposerMenuState } from "./useComposerMenuState";

const RING_RADIUS = 10.25;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function toneTextClass(tone: ContextWindowTone): string {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-muted-foreground";
}

const selectLatestUserMessageAt = (shell: { readonly latestUserMessageAt: string | null } | null) =>
  shell?.latestUserMessageAt ?? null;

function useWebContextUsageState(
  threadRef: ScopedThreadRef | null,
  selection: ModelSelection,
  compactDisabled: boolean | undefined,
  onCompactContext: (() => void) | undefined,
) {
  const thread = useQuietThreadProjection(threadRef);
  const history = useThreadHistory(threadRef);
  const latestUserMessageAt = useQuietThreadShellSelector(threadRef, selectLatestUserMessageAt);
  const freshSessionArmed = useFreshSessionArmed(threadRef ? scopedThreadKey(threadRef) : "");
  const projection = thread?.projection ?? null;
  const display = deriveContextWindowDisplay(projection, selection);
  const compactable =
    threadRef === null ||
    hasCompactableConversation({
      visibleTurnItems: projection?.visibleTurnItems ?? [],
      hasMoreHistory: history.hasMoreHistory,
      latestUserMessageAt,
    });
  const hasHeldQueuedRuns =
    projection?.runs.some((run) => run.status === "queued" && run.queueHeld === true) === true;
  return {
    display,
    onCompactContext: compactable ? onCompactContext : undefined,
    compactDisabled:
      Boolean(compactDisabled) ||
      freshSessionArmed ||
      hasHeldQueuedRuns ||
      display.status === "updating",
  };
}

export function ComposerContextUsage(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly selection: ModelSelection;
  readonly size?: ComposerControlSize | undefined;
  readonly hidden?: boolean | undefined;
  readonly compactDisabled?: boolean | undefined;
  readonly onCompactContext?: (() => void) | undefined;
}) {
  const locale = useLocale();
  const messages = useMessages();
  const [open, setOpen] = useComposerMenuState(Boolean(props.hidden));
  const { display, onCompactContext, compactDisabled } = useWebContextUsageState(
    props.threadRef,
    props.selection,
    props.compactDisabled,
    props.onCompactContext,
  );
  if (display.status === "unavailable") {
    return null;
  }
  const size = props.size ?? "sm";
  const gauge = contextWindowGauge(display);
  const { label } = contextWindowCopy(display, locale, messages);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<ComposerControl size={size} data-composer-context-usage="" />}
        aria-label={label}
        className={cn(
          "px-0 data-popup-open:bg-accent",
          size === "xs" ? "size-7 sm:size-6" : "size-7",
        )}
      >
        <ContextUsageRing gauge={gauge} size={size} />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align={size === "xs" ? "start" : "end"}
        width="sm"
        touchBackdrop
        {...composerFloatingLayerProps}
      >
        <ContextUsagePopoverBody
          display={display}
          gauge={gauge}
          compactDisabled={compactDisabled}
          onCompact={
            onCompactContext
              ? () => {
                  setOpen(false);
                  onCompactContext();
                }
              : undefined
          }
        />
      </PopoverPopup>
    </Popover>
  );
}

function ContextUsageRing(props: {
  readonly gauge: ContextWindowGauge;
  readonly size: ComposerControlSize;
}) {
  const { gauge, size } = props;
  const arcColor =
    gauge.tone === "error"
      ? "text-error"
      : gauge.tone === "warning"
        ? "text-warning"
        : "text-muted-foreground";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex items-center justify-center",
        size === "xs" ? "size-5.5 sm:size-5" : "size-6",
      )}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        data-composer-control-icon=""
        className={cn("size-full -rotate-90", arcColor)}
      >
        <circle
          cx="12"
          cy="12"
          r={RING_RADIUS}
          strokeWidth="1.75"
          className="stroke-muted-foreground/25 dark:stroke-muted-foreground/20"
        />
        {gauge.percentage > 0 ? (
          <circle
            cx="12"
            cy="12"
            r={RING_RADIUS}
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
            strokeDashoffset={RING_CIRCUMFERENCE * (1 - gauge.percentage / 100)}
            data-context-usage-arc=""
          />
        ) : null}
      </svg>
      <span
        data-context-usage-text=""
        className={cn(
          "pointer-events-none absolute inset-0 flex items-center justify-center font-semibold tracking-tighter tabular-nums",
          gauge.isFull ? "text-5xs" : size === "xs" ? "text-4xs sm:text-5xs" : "text-4xs",
          toneTextClass(gauge.tone),
        )}
      >
        {gauge.text}
      </span>
    </span>
  );
}

function ContextUsagePopoverBody(props: {
  readonly display: ContextWindowDisplay;
  readonly gauge: ContextWindowGauge;
  readonly compactDisabled: boolean;
  readonly onCompact?: (() => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const copy = contextWindowPopoverCopy(props.display, locale, messages);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-2">
        <PopoverTitle>{gt("Context window")}</PopoverTitle>
        {copy.usedSummary ? (
          <span className={cn("font-medium text-xs tabular-nums", toneTextClass(props.gauge.tone))}>
            {copy.usedSummary}
          </span>
        ) : null}
      </div>
      <div className="flex flex-col gap-0.5">
        <p className="text-sm tabular-nums">{copy.detail}</p>
        {copy.remainingSummary ? (
          <p className="text-xs text-muted-foreground tabular-nums">{copy.remainingSummary}</p>
        ) : null}
      </div>
      {copy.breakdown.length > 0 ? (
        <div className="flex flex-col gap-0.5 border-t border-border/60 pt-2 text-xs text-muted-foreground tabular-nums">
          {copy.breakdown.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}
      {copy.autoCompactNote ? (
        <p className="text-xs text-muted-foreground tabular-nums">{copy.autoCompactNote}</p>
      ) : null}
      {props.onCompact ? (
        <div className="flex flex-col">
          <Button
            size="xs"
            variant="outline"
            disabled={props.compactDisabled}
            onClick={props.onCompact}
          >
            <Minimize2Icon />
            {gt("Compact context")}
          </Button>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {gt("Latest reported usage. Unsent text is not included.")}
      </p>
    </div>
  );
}
