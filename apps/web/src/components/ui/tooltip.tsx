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

// Base UI's default, restated because a padding object zeroes the sides it omits.
const COLLISION_PADDING = 5;

const TooltipProvider = TooltipPrimitive.Provider;

export type TooltipVariant = "default" | "glass" | "code" | "path";

type TooltipActionsRef = RefObject<TooltipPrimitive.Root.Actions | null>;

type TrackedTooltip = { trigger: HTMLElement; owner: object; close: () => void };

// The compiler freezes context values; update tracked tooltips through calls instead of shared ref writes.
function createTooltipHoverTracker() {
  let hovered: TrackedTooltip | null = null;
  let focused: TrackedTooltip | null = null;
  let focusScrollFrame: number | null = null;
  const settleFocus = () => {
    if (focusScrollFrame !== null) cancelAnimationFrame(focusScrollFrame);
    focusScrollFrame = null;
  };
  const blur = (owner: object) => {
    if (focused?.owner !== owner) return;
    settleFocus();
    focused = null;
  };
  const release = (owner: object) => {
    if (hovered?.owner === owner) hovered = null;
    blur(owner);
  };
  return {
    hover(trigger: HTMLElement, owner: object, close: () => void) {
      hovered = { trigger, owner, close };
    },
    focus(trigger: HTMLElement, owner: object, close: () => void) {
      settleFocus();
      focused = { trigger, owner, close };
      // Browser focus scrolling is dispatched before the next animation frame.
      focusScrollFrame = requestAnimationFrame(() => {
        focusScrollFrame = null;
      });
    },
    blur,
    release,
    settleFocus,
    dismiss(dismissFocused: boolean) {
      const focusScrollPending = focusScrollFrame !== null;
      settleFocus();
      const tooltips =
        hovered?.owner === focused?.owner && hovered?.trigger === focused?.trigger
          ? [focused ?? hovered]
          : [hovered, focused];
      for (const tooltip of tooltips) {
        if (!tooltip) continue;
        const active = tooltip.trigger.ownerDocument.activeElement;
        if (
          active &&
          tooltip.trigger.contains(active) &&
          active.matches(":focus-visible") &&
          (!dismissFocused || focusScrollPending)
        )
          continue;
        if (hovered === tooltip || hovered?.trigger === tooltip.trigger) hovered = null;
        if (focused?.trigger === tooltip.trigger) focused = null;
        tooltip.close();
      }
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
  onKeyDownCapture,
  onPointerDownCapture,
  dismissFocused = false,
  className,
  ...props
}: ComponentProps<"div"> & {
  holdPositionOnExit?: boolean;
  /** Also dismiss keyboard-focused tooltips when the user scrolls. */
  dismissFocused?: boolean;
}) {
  const [tracker] = useState(createTooltipHoverTracker);
  return (
    <TooltipScrollContext value={{ tracker, holdPositionOnExit }}>
      <div
        {...props}
        className={cn("data-[workspace-focus-default]:outline-none", className)}
        onWheelCapture={(event) => {
          tracker.settleFocus();
          onWheelCapture?.(event);
        }}
        onKeyDownCapture={(event) => {
          tracker.settleFocus();
          onKeyDownCapture?.(event);
        }}
        onPointerDownCapture={(event) => {
          tracker.settleFocus();
          onPointerDownCapture?.(event);
        }}
        onScrollCapture={(event) => {
          onScrollCapture?.(event);
          tracker.dismiss(dismissFocused);
        }}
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
      onFocus={(event) => {
        props.onFocus?.(event);
        tracker.focus(event.currentTarget, actionsRef, () => actionsRef.current?.close());
      }}
      onBlur={(event) => {
        props.onBlur?.(event);
        tracker.blur(actionsRef);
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
        "pointer-events-none z-[140] max-w-(--available-width) transition-[top,left,right,bottom,transform] data-instant:transition-none",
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
  sideOffset = 4,
  side = "top",
  variant = "default",
  anchor,
  instantPosition = false,
  children,
  ...props
}: TooltipPrimitive.Popup.Props & {
  align?: TooltipPrimitive.Positioner.Props["align"];
  side?: TooltipPrimitive.Positioner.Props["side"];
  sideOffset?: TooltipPrimitive.Positioner.Props["sideOffset"];
  variant?: TooltipVariant;
  anchor?: TooltipPrimitive.Positioner.Props["anchor"];
  /** Move to a new anchor at once rather than sliding from the previous one. */
  instantPosition?: boolean;
}) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPositioner
        align={align}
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
