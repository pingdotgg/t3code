import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { usePortalContainer } from "./portal-container";

// Base UI's default, restated because a padding object zeroes the sides it omits.
const COLLISION_PADDING = 5;

const TooltipProvider = TooltipPrimitive.Provider;

export type TooltipVariant = "default" | "glass" | "code" | "path";

type TooltipActionsRef = RefObject<TooltipPrimitive.Root.Actions | null>;

const TOOLTIP_SCROLL_IDLE_MS = 140;

// The compiler freezes context values; update hovered tooltips through calls instead of shared ref writes.
function createTooltipHoverTracker() {
  let hovered: { trigger: HTMLElement; owner: object; close: () => void } | null = null;
  const deferred = new Map<HTMLElement, () => void>();
  let scrolling = false;
  let lastScrollAt = 0;
  let scrollIdleTimer: ReturnType<typeof setTimeout> | undefined;
  const onScrollIdle = () => {
    scrollIdleTimer = undefined;
    if (!scrolling) return;
    const remaining = TOOLTIP_SCROLL_IDLE_MS - (performance.now() - lastScrollAt);
    if (remaining > 4) {
      scrollIdleTimer = setTimeout(onScrollIdle, Math.max(32, remaining));
      return;
    }
    scrolling = false;
    const entries = Array.from(deferred.entries());
    deferred.clear();
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [trigger, resume] = entries[i]!;
      if (trigger.isConnected && trigger.matches(":hover")) {
        resume();
        break;
      }
    }
  };
  return {
    hover(trigger: HTMLElement, owner: object, close: () => void) {
      deferred.clear();
      hovered = { trigger, owner, close };
    },
    deferHover(trigger: HTMLElement, resume: () => void) {
      deferred.delete(trigger);
      deferred.set(trigger, resume);
    },
    clearDeferred(trigger: HTMLElement) {
      deferred.delete(trigger);
    },
    release(owner: object) {
      if (hovered?.owner === owner) hovered = null;
    },
    isScrolling() {
      return scrolling;
    },
    markScrolling() {
      lastScrollAt = performance.now();
      if (!scrolling) {
        scrolling = true;
        this.dismissUnfocused();
      } else if (hovered) {
        this.dismissUnfocused();
      }
      if (scrollIdleTimer === undefined) {
        scrollIdleTimer = setTimeout(onScrollIdle, TOOLTIP_SCROLL_IDLE_MS);
      }
    },
    dispose() {
      if (scrollIdleTimer !== undefined) {
        clearTimeout(scrollIdleTimer);
        scrollIdleTimer = undefined;
      }
      scrolling = false;
      lastScrollAt = 0;
      hovered = null;
      deferred.clear();
    },
    dismissUnfocused() {
      const tooltip = hovered;
      if (!tooltip) return;
      const focused = tooltip.trigger.ownerDocument.activeElement;
      if (focused && tooltip.trigger.contains(focused) && focused.matches(":focus-visible")) {
        return;
      }
      hovered = null;
      tooltip.close();
    },
  };
}

type TooltipHoverTracker = ReturnType<typeof createTooltipHoverTracker>;
const TooltipHoverContext = createContext<TooltipActionsRef | null>(null);
const TooltipScrollContext = createContext<{
  tracker: TooltipHoverTracker;
  holdPositionOnExit: boolean;
} | null>(null);

function TooltipScrollDismissArea({
  holdPositionOnExit = false,
  onScrollCapture,
  onWheelCapture,
  ref,
  ...props
}: ComponentProps<"div"> & { holdPositionOnExit?: boolean }) {
  const [tracker] = useState(createTooltipHoverTracker);
  return (
    <TooltipScrollContext value={{ tracker, holdPositionOnExit }}>
      <div
        {...props}
        ref={(node) => {
          const forwardedCleanup =
            typeof ref === "function"
              ? ref(node)
              : ref
                ? ((ref.current = node), undefined)
                : undefined;
          if (!node) {
            tracker.dispose();
            return;
          }
          const onScroll = () => {
            tracker.markScrolling();
          };
          const onWheel = (event: WheelEvent) => {
            if (event.deltaY !== 0 || event.deltaX !== 0) {
              tracker.markScrolling();
            }
          };
          node.addEventListener("scroll", onScroll, { capture: true, passive: true });
          node.addEventListener("wheel", onWheel, { capture: true, passive: true });
          return () => {
            node.removeEventListener("scroll", onScroll, { capture: true });
            node.removeEventListener("wheel", onWheel, { capture: true });
            tracker.dispose();
            if (typeof forwardedCleanup === "function") {
              forwardedCleanup();
            } else if (ref && typeof ref !== "function") {
              ref.current = null;
            }
          };
        }}
        onScrollCapture={onScrollCapture}
        onWheelCapture={onWheelCapture}
      />
    </TooltipScrollContext>
  );
}

function Tooltip<Payload>(props: TooltipPrimitive.Root.Props<Payload>) {
  const tracker = useTooltipScrollTracker();
  const localActionsRef = useRef<TooltipPrimitive.Root.Actions | null>(null);
  const actionsRef = props.actionsRef ?? localActionsRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases this tooltip from the scroll tracker on unmount
  useEffect(() => () => tracker?.release(actionsRef), [actionsRef, tracker]);

  if (!tracker) return <TooltipPrimitive.Root {...props} />;
  return (
    <TooltipHoverContext value={actionsRef}>
      <TooltipPrimitive.Root
        {...props}
        actionsRef={actionsRef}
        onOpenChange={(open, details) => {
          props.onOpenChange?.(open, details);
          if (!open && !details.isCanceled) tracker.release(actionsRef);
        }}
      />
    </TooltipHoverContext>
  );
}

function TooltipTrigger(props: TooltipPrimitive.Trigger.Props) {
  const tracker = useTooltipScrollTracker();
  const actionsRef = use(TooltipHoverContext);
  if (!tracker || !actionsRef) {
    return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
  }
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      {...props}
      onMouseEnter={(event) => {
        props.onMouseEnter?.(event);
        // Base UI also cancels delayed hover opens through this action.
        tracker.hover(event.currentTarget, actionsRef, () => actionsRef.current?.close());
      }}
    />
  );
}

function TooltipPositioner({
  instantPosition = false,
  ...props
}: TooltipPrimitive.Positioner.Props & { instantPosition?: boolean }) {
  const titlebarHeight = useNativeTitlebarHeight();
  const holdPositionOnExit = use(TooltipScrollContext)?.holdPositionOnExit;
  return (
    <TooltipPrimitive.Positioner
      className={cn(
        "pointer-events-none z-[140] max-w-(--available-width) transition-[top,left,right,bottom,transform] data-instant:transition-none motion-reduce:transition-none",
        // Defer repositioning until the popup's fade finishes when its trigger scrolls away.
        holdPositionOnExit && "data-closed:delay-(--default-transition-duration)",
        instantPosition && "transition-none",
      )}
      collisionPadding={{
        top: COLLISION_PADDING + titlebarHeight,
        right: COLLISION_PADDING,
        bottom: COLLISION_PADDING,
        left: COLLISION_PADDING,
      }}
      data-slot="tooltip-positioner"
      {...props}
    />
  );
}

function TooltipPath({ children }: { children: string }) {
  return (
    <span dir="ltr" className="whitespace-pre-wrap">
      {Array.from(children.matchAll(/[^\\/]*[\\/]+|[^\\/]+/gu), (segment) => (
        <span key={segment.index} className="inline-block max-w-full align-top">
          {segment[0]}
        </span>
      ))}
    </span>
  );
}

function TooltipPopup({
  className,
  align = "center",
  collisionAvoidance,
  sideOffset = 4,
  side = "top",
  variant = "default",
  anchor,
  instantPosition = false,
  children,
  ...props
}: TooltipPrimitive.Popup.Props & {
  align?: TooltipPrimitive.Positioner.Props["align"];
  collisionAvoidance?: TooltipPrimitive.Positioner.Props["collisionAvoidance"];
  side?: TooltipPrimitive.Positioner.Props["side"];
  sideOffset?: TooltipPrimitive.Positioner.Props["sideOffset"];
  variant?: TooltipVariant;
  anchor?: TooltipPrimitive.Positioner.Props["anchor"];
  /** Move to a new anchor at once rather than sliding from the previous one. */
  instantPosition?: boolean;
}) {
  return (
    <TooltipPrimitive.Portal container={usePortalContainer()}>
      <TooltipPositioner
        align={align}
        collisionAvoidance={collisionAvoidance}
        anchor={anchor}
        side={side}
        sideOffset={sideOffset}
        instantPosition={instantPosition}
      >
        <TooltipPrimitive.Popup
          className={cn(
            "relative flex origin-(--transform-origin) rounded-md text-popover-foreground text-xs transition-[scale,opacity] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 data-instant:duration-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
            variant === "glass"
              ? "dropdown-glass shadow-xl shadow-black/25 before:hidden"
              : "border bg-popover not-dark:bg-clip-padding shadow-md/5",
            variant === "code" || variant === "path"
              ? "wrap-anywhere text-left font-mono text-[11px] leading-relaxed"
              : "max-w-80 wrap-anywhere whitespace-normal leading-snug",
            variant === "code" && "max-w-120",
            variant === "path" &&
              "max-w-[min(30rem,var(--available-width))] data-open:pointer-events-auto",
            className,
          )}
          data-slot="tooltip-popup"
          {...props}
        >
          <div className="min-w-0 px-2 py-1" data-slot="tooltip-viewport">
            {variant === "path" && typeof children === "string" ? (
              <TooltipPath>{children}</TooltipPath>
            ) : (
              children
            )}
          </div>
        </TooltipPrimitive.Popup>
      </TooltipPositioner>
    </TooltipPrimitive.Portal>
  );
}

/** The enclosing TooltipScrollDismissArea's tracker, for triggers that bypass TooltipTrigger. */
const useTooltipScrollTracker = () => use(TooltipScrollContext)?.tracker ?? null;
/** Whether the enclosing TooltipScrollDismissArea keeps a closing tooltip where it opened. */
const useTooltipHoldPositionOnExit = () => use(TooltipScrollContext)?.holdPositionOnExit ?? false;

export {
  TooltipProvider,
  Tooltip,
  TooltipTrigger,
  TooltipPopup,
  TooltipPath,
  TooltipScrollDismissArea,
  useTooltipHoldPositionOnExit,
  useTooltipScrollTracker,
};
