import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import {
  createContext,
  use,
  useEffect,
  useId,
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

// The compiler freezes context values; update hovered tooltips through calls instead of shared ref writes.
function createTooltipHoverTracker() {
  let hovered: { trigger: HTMLElement; owner: object; close: () => void } | null = null;
  return {
    hover(trigger: HTMLElement, owner: object, close: () => void) {
      hovered = { trigger, owner, close };
    },
    release(owner: object) {
      if (hovered?.owner === owner) hovered = null;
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

/** The element an open tooltip describes. */
const TooltipDescribedTriggerContext = createContext<Element | null>(null);

function setAriaDescribedBy(element: Element, id: string, present: boolean) {
  const tokens = (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  const next = present
    ? tokens.includes(id)
      ? tokens
      : [...tokens, id]
    : tokens.filter((token) => token !== id);
  if (next.length > 0) element.setAttribute("aria-describedby", next.join(" "));
  else element.removeAttribute("aria-describedby");
}

function TooltipScrollDismissArea({
  holdPositionOnExit = false,
  onScrollCapture,
  ...props
}: ComponentProps<"div"> & { holdPositionOnExit?: boolean }) {
  const [tracker] = useState(createTooltipHoverTracker);
  return (
    <TooltipScrollContext value={{ tracker, holdPositionOnExit }}>
      <div
        {...props}
        onScrollCapture={(event) => {
          onScrollCapture?.(event);
          tracker.dismissUnfocused();
        }}
      />
    </TooltipScrollContext>
  );
}

/**
 * Base UI attaches hover listeners to the first element the trigger renders. When the trigger can
 * change element type while mounted, give `Tooltip` a `key` that changes with it. A `key` on
 * `TooltipTrigger` alone leaves an open popup without its anchor.
 */
function Tooltip<Payload>(props: TooltipPrimitive.Root.Props<Payload>) {
  const tracker = useTooltipScrollTracker();
  const localActionsRef = useRef<TooltipPrimitive.Root.Actions | null>(null);
  const actionsRef = props.actionsRef ?? localActionsRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases this tooltip from the scroll tracker on unmount
  useEffect(() => () => tracker?.release(actionsRef), [actionsRef, tracker]);

  const [describedTrigger, setDescribedTrigger] = useState<Element | null>(null);

  return (
    <TooltipHoverContext value={tracker ? actionsRef : null}>
      <TooltipDescribedTriggerContext value={describedTrigger}>
        <TooltipPrimitive.Root
          {...props}
          actionsRef={tracker ? actionsRef : props.actionsRef}
          onOpenChange={(open, details) => {
            props.onOpenChange?.(open, details);
            if (details.isCanceled) return;
            setDescribedTrigger(open ? (details.trigger ?? null) : null);
            if (!open) tracker?.release(actionsRef);
          }}
        />
      </TooltipDescribedTriggerContext>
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
  descriptionId,
  ...props
}: TooltipPrimitive.Positioner.Props & {
  instantPosition?: boolean;
  descriptionId: string | null;
}) {
  const describedTrigger = use(TooltipDescribedTriggerContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links the trigger DOM element to its mounted popup via aria-describedby
  useEffect(() => {
    if (!describedTrigger || descriptionId === null) return;
    setAriaDescribedBy(describedTrigger, descriptionId, true);
    return () => setAriaDescribedBy(describedTrigger, descriptionId, false);
  }, [describedTrigger, descriptionId]);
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
  describesTrigger = true,
  id,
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
  /** Turn off when the trigger's own name or description already has these details. */
  describesTrigger?: boolean;
}) {
  const generatedId = useId();
  const popupId = id ?? generatedId;
  return (
    // Read through the trigger's aria-describedby. Hiding only the popup would leave this
    // container at the end of the page as an empty "clickable" in NVDA.
    <TooltipPrimitive.Portal container={usePortalContainer()} aria-hidden="true">
      <TooltipPositioner
        align={align}
        collisionAvoidance={collisionAvoidance}
        anchor={anchor}
        side={side}
        sideOffset={sideOffset}
        instantPosition={instantPosition}
        descriptionId={describesTrigger ? popupId : null}
      >
        <TooltipPrimitive.Popup
          id={popupId}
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
          <div
            className={cn(
              "min-w-0 px-2 py-1",
              !props.dir && variant !== "code" && "[unicode-bidi:plaintext]",
            )}
            data-slot="tooltip-viewport"
          >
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
  setAriaDescribedBy,
  useTooltipHoldPositionOnExit,
  useTooltipScrollTracker,
};
