import type {
  BotEnvironmentSwitcherStatus,
  BotEnvironmentSwitcherTone,
} from "@t3tools/client-runtime/bot";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type RefObject } from "react";

import { cn } from "../../lib/utils";

export interface BotEnvironmentSwitcherItem {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: BotEnvironmentSwitcherStatus;
}

interface ScheduledTimer {
  readonly win: Window;
  readonly id: number;
}

const DOT_CLASS: Readonly<Record<BotEnvironmentSwitcherTone, string>> = {
  danger: "bg-destructive",
  attention: "bg-warning",
  working: "bg-success",
  idle: "bg-muted-foreground/50",
};

const HOVER_OPEN_DELAY_MS = 120;
const HOVER_CLOSE_DELAY_MS = 220;

function formatPendingBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
}

function clearTimerRef(timerRef: RefObject<ScheduledTimer | null>): void {
  const scheduled = timerRef.current;
  if (scheduled === null) return;
  scheduled.win.clearTimeout(scheduled.id);
  timerRef.current = null;
}

/**
 * Single-row inline horizontal expand/collapse Bot machine switcher. Stays collapsed to the
 * active machine pill (with an aggregated badge for other machines' pending/error states) and
 * slides sibling machines open horizontally on hover or click.
 */
export function BotEnvironmentSwitcher({
  items,
  activeEnvironmentId,
  onSelectEnvironment,
}: {
  readonly items: ReadonlyArray<BotEnvironmentSwitcherItem>;
  readonly activeEnvironmentId: EnvironmentId;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const panelId = useId();
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoveredOpen, setHoveredOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const activeButtonRef = useRef<HTMLButtonElement>(null);
  const openTimerRef = useRef<ScheduledTimer | null>(null);
  const closeTimerRef = useRef<ScheduledTimer | null>(null);
  const expanded = items.length > 1 && (pinnedOpen || hoveredOpen);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending hover timers on unmount
  useEffect(() => {
    return () => {
      clearTimerRef(openTimerRef);
      clearTimerRef(closeTimerRef);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapses the inline switcher on outside click or keyboard focus shift without shifting sibling controls mid-click
  useEffect(() => {
    if (!expanded) return;
    const doc = containerRef.current?.ownerDocument ?? document;
    const win = doc.defaultView ?? window;
    let pointerDownOutside = false;
    let resetPointerTimer: number | null = null;
    const clearResetTimer = () => {
      if (resetPointerTimer !== null) {
        win.clearTimeout(resetPointerTimer);
        resetPointerTimer = null;
      }
    };
    const dismiss = () => {
      pointerDownOutside = false;
      clearResetTimer();
      clearTimerRef(openTimerRef);
      clearTimerRef(closeTimerRef);
      setPinnedOpen(false);
      setHoveredOpen(false);
    };
    const isOutside = (target: EventTarget | null) =>
      containerRef.current !== null && !containerRef.current.contains(target as Node);
    const handlePointerDown = (event: PointerEvent) => {
      clearResetTimer();
      pointerDownOutside = isOutside(event.target);
    };
    const handlePointerUp = () => {
      if (!pointerDownOutside) return;
      clearResetTimer();
      // If pointerup does not synthesize a click (e.g. pointer dragged away), clear the flag.
      resetPointerTimer = win.setTimeout(() => {
        resetPointerTimer = null;
        pointerDownOutside = false;
      }, 0);
    };
    const handlePointerCancel = () => {
      clearResetTimer();
      pointerDownOutside = false;
    };
    const handleClick = (event: MouseEvent) => {
      clearResetTimer();
      pointerDownOutside = false;
      if (isOutside(event.target)) {
        dismiss();
      }
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (!pointerDownOutside && isOutside(event.target)) {
        dismiss();
      }
    };
    doc.addEventListener("pointerdown", handlePointerDown, true);
    doc.addEventListener("pointerup", handlePointerUp, true);
    doc.addEventListener("pointercancel", handlePointerCancel, true);
    doc.addEventListener("click", handleClick, true);
    doc.addEventListener("focusin", handleFocusIn);
    return () => {
      clearResetTimer();
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      doc.removeEventListener("pointerup", handlePointerUp, true);
      doc.removeEventListener("pointercancel", handlePointerCancel, true);
      doc.removeEventListener("click", handleClick, true);
      doc.removeEventListener("focusin", handleFocusIn);
    };
  }, [expanded]);

  if (items.length <= 1) return null;
  const activeItem =
    items.find((item) => item.environmentId === activeEnvironmentId) ?? items[0] ?? null;
  if (activeItem === null) return null;

  const otherItems = items.filter((item) => item.environmentId !== activeItem.environmentId);
  let otherPendingCount = 0;
  let otherHasDanger = false;
  for (const item of otherItems) {
    otherPendingCount += item.status.pendingCount;
    if (item.status.tone === "danger") otherHasDanger = true;
  }

  const clearTimers = () => {
    clearTimerRef(openTimerRef);
    clearTimerRef(closeTimerRef);
  };

  const collapse = () => {
    clearTimers();
    setPinnedOpen(false);
    setHoveredOpen(false);
  };

  const handlePointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    clearTimerRef(closeTimerRef);
    if (expanded || openTimerRef.current !== null) return;
    const win = event.currentTarget.ownerDocument.defaultView ?? window;
    openTimerRef.current = {
      win,
      id: win.setTimeout(() => {
        openTimerRef.current = null;
        setHoveredOpen(true);
      }, HOVER_OPEN_DELAY_MS),
    };
  };

  const handlePointerLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    clearTimerRef(openTimerRef);
    if (pinnedOpen || !hoveredOpen) return;
    const win = event.currentTarget.ownerDocument.defaultView ?? window;
    closeTimerRef.current = {
      win,
      id: win.setTimeout(() => {
        closeTimerRef.current = null;
        setHoveredOpen(false);
      }, HOVER_CLOSE_DELAY_MS),
    };
  };

  const handleActivePillClick = () => {
    clearTimers();
    if (pinnedOpen) {
      setPinnedOpen(false);
      setHoveredOpen(false);
      return;
    }
    // Clicking after hover-open pins the strip open instead of collapsing it under the cursor.
    setPinnedOpen(true);
  };

  const handleChevronClick = () => {
    clearTimers();
    if (expanded) {
      setPinnedOpen(false);
      setHoveredOpen(false);
    } else {
      setPinnedOpen(true);
    }
  };

  const activeLabel =
    otherPendingCount > 0 && otherHasDanger
      ? gt`Switch Bot machine, ${{ label: activeItem.label }}, ${{ count: otherPendingCount }} pending and error elsewhere`
      : otherPendingCount > 0
        ? gt`Switch Bot machine, ${{ label: activeItem.label }}, ${{ count: otherPendingCount }} pending elsewhere`
        : otherHasDanger
          ? gt`Switch Bot machine, ${{ label: activeItem.label }}, error elsewhere`
          : gt`Switch Bot machine, ${{ label: activeItem.label }}`;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      collapse();
      activeButtonRef.current?.focus();
      return;
    }
    const win = event.currentTarget.ownerDocument.defaultView ?? window;
    const isRtl = win.getComputedStyle(event.currentTarget).direction === "rtl";
    const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
    const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";

    if (!expanded) {
      if (event.key === forwardKey) {
        event.preventDefault();
        clearTimers();
        setPinnedOpen(true);
        const firstOther = containerRef.current?.querySelector<HTMLElement>(
          "[data-bot-machine-option]",
        );
        win.requestAnimationFrame(() => firstOther?.focus());
      }
      return;
    }

    if (
      event.key !== forwardKey &&
      event.key !== backwardKey &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const buttons = [
      ...(containerRef.current?.querySelectorAll<HTMLElement>("[data-bot-machine-trigger]") ?? []),
      ...(containerRef.current?.querySelectorAll<HTMLElement>("[data-bot-machine-option]") ?? []),
    ];
    if (buttons.length <= 1) return;
    const activeEl = event.currentTarget.ownerDocument.activeElement as HTMLElement | null;
    const currentIndex = activeEl ? buttons.indexOf(activeEl) : 0;
    let nextIndex = currentIndex < 0 ? 0 : currentIndex;
    if (event.key === forwardKey) {
      nextIndex = (nextIndex + 1) % buttons.length;
    } else if (event.key === backwardKey) {
      nextIndex = (nextIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = buttons.length - 1;
    }
    event.preventDefault();
    buttons[nextIndex]?.focus();
  };

  return (
    <div
      ref={containerRef}
      data-testid="bot-environment-switcher"
      data-expanded={expanded ? "true" : "false"}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onKeyDown={handleKeyDown}
      className="inline-flex h-7 min-w-0 max-w-full shrink items-center overflow-hidden rounded-lg bg-muted/60 p-0.5 [-webkit-app-region:no-drag]"
    >
      <button
        ref={activeButtonRef}
        type="button"
        data-bot-machine-trigger
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-label={activeLabel}
        onClick={handleActivePillClick}
        className="inline-flex h-6 min-w-0 shrink cursor-pointer items-center gap-1.5 rounded-md bg-background px-2 text-xs font-medium text-foreground shadow-2xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[activeItem.status.tone])}
        />
        <span data-privacy="project" className="min-w-0 max-w-28 truncate">
          {activeItem.label}
        </span>
        {!expanded && otherPendingCount > 0 ? (
          <span
            aria-hidden
            className={cn(
              "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums",
              otherHasDanger
                ? "bg-error-surface text-destructive-foreground"
                : "bg-warning-surface text-warning-foreground",
            )}
          >
            {formatPendingBadge(otherPendingCount)}
          </span>
        ) : !expanded && otherHasDanger ? (
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
        ) : null}
      </button>

      <div
        id={panelId}
        role="group"
        aria-label={gt`Switch Bot machine`}
        aria-hidden={!expanded}
        inert={!expanded || undefined}
        className={cn(
          "grid min-w-0 overflow-hidden transition-[grid-template-columns,opacity] duration-180 ease-out motion-reduce:transition-none",
          expanded
            ? "grid-cols-[1fr] opacity-100"
            : "pointer-events-none grid-cols-[0fr] opacity-0",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 max-w-[min(24rem,50cqw)] items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            expanded && "ps-0.5",
          )}
        >
          {otherItems.map((item) => {
            const pending = item.status.pendingCount;
            const optionLabel =
              pending > 0 && item.status.tone === "danger"
                ? gt`${{ label: item.label }}, ${{ count: pending }} pending, error`
                : pending > 0
                  ? gt`${{ label: item.label }}, ${{ count: pending }} pending`
                  : item.status.tone === "danger"
                    ? gt`${{ label: item.label }}, error`
                    : item.label;
            return (
              <button
                key={item.environmentId}
                type="button"
                data-bot-machine-option
                tabIndex={expanded ? 0 : -1}
                aria-label={optionLabel}
                onClick={() => {
                  collapse();
                  onSelectEnvironment(item.environmentId);
                }}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-background/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[item.status.tone])}
                />
                <span data-privacy="project" className="max-w-28 truncate">
                  {item.label}
                </span>
                {pending > 0 ? (
                  <span
                    aria-hidden
                    className={cn(
                      "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums",
                      item.status.tone === "danger"
                        ? "bg-error-surface text-destructive-foreground"
                        : "bg-warning-surface text-warning-foreground",
                    )}
                  >
                    {formatPendingBadge(pending)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        onClick={handleChevronClick}
        className="inline-flex h-6 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:text-foreground"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 transition-transform duration-180 motion-reduce:transition-none",
            expanded ? "rotate-180 rtl:rotate-0" : "rtl:rotate-180",
          )}
        />
      </button>
    </div>
  );
}
