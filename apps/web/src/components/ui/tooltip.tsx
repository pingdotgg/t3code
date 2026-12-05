import {
  createTooltipController,
  Tooltip as TooltipPrimitive,
  TooltipContent as TooltipContentPrimitive,
  TooltipTrigger as TooltipTriggerPrimitive,
  type TooltipController,
} from "@ui-sdk/react/tooltip";
import {
  createContext,
  use,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import {
  defaultPortalContainer,
  definedProps,
  renderElement,
  withPopupTriggerAttrs,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";

const forwardedTooltipEscapes = new WeakSet<Event>();
const tooltipPeerOpenListeners = new Set<(openedController: object) => void>();
const TooltipSupersededContext = createContext<boolean>(false);

const COLLISION_PADDING = 5;

const TooltipProviderContext = createContext<{
  delay?: number | undefined;
  closeDelay?: number | undefined;
} | null>(null);

type TooltipTiming = { delay?: number | undefined; closeDelay?: number | undefined } | null;

const TooltipTriggerTimingContext = createContext<React.Dispatch<
  React.SetStateAction<TooltipTiming>
> | null>(null);

function TooltipProvider({
  children,
  delay,
  closeDelay,
}: {
  children?: ReactNode;
  delay?: number | undefined;
  closeDelay?: number | undefined;
  timeout?: number | undefined;
}) {
  return <TooltipProviderContext value={{ delay, closeDelay }}>{children}</TooltipProviderContext>;
}

interface TooltipActions {
  close: () => void;
  unmount: () => void;
}

type TooltipActionsRef = RefObject<TooltipActions | null>;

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
const TooltipControllerContext = createContext<TooltipController<unknown> | null>(null);
const TooltipScrollContext = createContext<{
  tracker: TooltipHoverTracker;
  holdPositionOnExit: boolean;
} | null>(null);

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

type TooltipProps = UiSdkProps<typeof TooltipPrimitive> & {
  actionsRef?: TooltipActionsRef | undefined;
};

function Tooltip({
  actionsRef,
  controller: controllerProp,
  delay,
  closeDelay,
  onOpenChange,
  ...props
}: TooltipProps) {
  const providerTiming = use(TooltipProviderContext);
  const [triggerTiming, setTriggerTiming] = useState<{
    delay?: number | undefined;
    closeDelay?: number | undefined;
  } | null>(null);
  const tracker = useTooltipScrollTracker();
  const [localController] = useState(() => createTooltipController());
  const controller = controllerProp ?? localController;
  const [superseded, setSuperseded] = useState(false);

  useImperativeHandle(
    actionsRef,
    () => ({
      close: () => {
        controller.close();
      },
      unmount: () => {
        controller.close();
      },
    }),
    [controller],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases this tooltip from the scroll tracker and peer-open listeners on unmount
  useEffect(() => {
    const onPeerOpen = (openedController: object) => {
      if (openedController !== controller) {
        setSuperseded(true);
      }
    };
    tooltipPeerOpenListeners.add(onPeerOpen);
    return () => {
      tooltipPeerOpenListeners.delete(onPeerOpen);
      tracker?.release(controller);
    };
  }, [controller, tracker]);

  const primitiveProps = definedProps({
    ...props,
    closeDelay: closeDelay ?? triggerTiming?.closeDelay ?? providerTiming?.closeDelay,
    controller,
    delay: delay ?? triggerTiming?.delay ?? providerTiming?.delay,
    onOpenChange: (
      open: boolean,
      details: Parameters<NonNullable<UiSdkProps<typeof TooltipPrimitive>["onOpenChange"]>>[1],
    ) => {
      if (open) {
        setSuperseded(false);
        for (const notify of tooltipPeerOpenListeners) {
          notify(controller);
        }
      }
      onOpenChange?.(open, details);
      if (!open && !details.canceled && tracker) tracker.release(controller);
      if (
        !open &&
        !details.canceled &&
        details.reason === "escape-key" &&
        details.event instanceof KeyboardEvent &&
        !forwardedTooltipEscapes.has(details.event)
      ) {
        const target = details.event.target;
        if (
          target instanceof Element &&
          target.closest('[role="dialog"][data-open], [role="alertdialog"][data-open]')
        ) {
          const forwarded = new KeyboardEvent("keydown", {
            key: "Escape",
            code: "Escape",
            bubbles: true,
            cancelable: true,
            repeat: details.event.repeat,
          });
          forwardedTooltipEscapes.add(forwarded);
          queueMicrotask(() => {
            if (target.isConnected) target.dispatchEvent(forwarded);
          });
        }
      }
    },
  });

  const content = (
    <TooltipSupersededContext value={superseded}>
      <TooltipTriggerTimingContext value={setTriggerTiming}>
        <TooltipPrimitive {...primitiveProps} />
      </TooltipTriggerTimingContext>
    </TooltipSupersededContext>
  );

  if (!tracker) return content;
  return <TooltipControllerContext value={controller}>{content}</TooltipControllerContext>;
}

type TooltipTriggerProps = UiSdkProps<typeof TooltipTriggerPrimitive> & {
  delay?: number | undefined;
  closeDelay?: number | undefined;
};

function TooltipTrigger({
  delay,
  closeDelay,
  onMouseEnter,
  render,
  ...props
}: TooltipTriggerProps) {
  const setTriggerTiming = use(TooltipTriggerTimingContext);
  const tracker = useTooltipScrollTracker();
  const controller = use(TooltipControllerContext);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards legacy per-trigger delay/closeDelay props up to the enclosing Tooltip root
  useLayoutEffect(() => {
    if (!setTriggerTiming) return;
    if (delay === undefined && closeDelay === undefined) {
      setTriggerTiming((prev) => (prev === null ? prev : null));
      return;
    }
    setTriggerTiming((prev) =>
      prev?.delay === delay && prev?.closeDelay === closeDelay ? prev : { delay, closeDelay },
    );
  }, [closeDelay, delay, setTriggerTiming]);
  const primitiveProps = definedProps({
    ...props,
    onMouseEnter:
      tracker && controller
        ? (event: React.MouseEvent<HTMLButtonElement>) => {
            onMouseEnter?.(event);
            tracker.hover(event.currentTarget, controller, () => {
              controller.close();
            });
          }
        : onMouseEnter,
  });

  return (
    <TooltipTriggerPrimitive
      render={withPopupTriggerAttrs("tooltip-trigger", render)}
      {...primitiveProps}
    />
  );
}

export type TooltipVariant = "default" | "glass" | "code" | "path";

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
  ref,
  render,
  children,
  ...props
}: UiSdkProps<typeof TooltipContentPrimitive> & {
  variant?: TooltipVariant | undefined;
  /** Move to a new anchor at once rather than sliding from the previous one. */
  instantPosition?: boolean | undefined;
}) {
  const titlebarHeight = useNativeTitlebarHeight();
  const superseded = use(TooltipSupersededContext);

  const primitiveProps = definedProps({
    ...props,
    align,
    anchor,
    collisionPadding: COLLISION_PADDING + titlebarHeight,
    container: props.container ?? defaultPortalContainer(),
    side,
    sideOffset,
  });

  return (
    <TooltipContentPrimitive
      ref={ref}
      className={cn(
        "pointer-events-none relative flex max-w-(--available-width) origin-(--transform-origin) rounded-md text-popover-foreground text-xs transition-[scale,opacity] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 data-instant:duration-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
        instantPosition && "transition-none",
        variant === "glass"
          ? "dropdown-glass shadow-xl shadow-black/25 before:hidden"
          : "border bg-popover not-dark:bg-clip-padding shadow-md/5",
        variant === "code" || variant === "path"
          ? "wrap-anywhere whitespace-normal text-left font-mono text-[11px] leading-relaxed"
          : "max-w-80 wrap-anywhere whitespace-normal leading-snug",
        variant === "code" && "max-w-120",
        variant === "path" &&
          "max-w-[min(30rem,var(--available-width))] data-open:pointer-events-auto",
        className,
      )}
      render={(contentProps, state) => {
        if (contentProps.hidden || (!state.open && superseded)) return <></>;
        return renderElement(
          "div",
          {
            ...contentProps,
            "data-slot": "tooltip-popup",
          },
          render,
          state,
        );
      }}
      {...primitiveProps}
    >
      <div className="contents" data-slot="tooltip-positioner">
        <div className="min-w-0 px-2 py-1" data-slot="tooltip-viewport">
          {variant === "path" && typeof children === "string" ? (
            <TooltipPath>{children}</TooltipPath>
          ) : (
            children
          )}
        </div>
      </div>
    </TooltipContentPrimitive>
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
  type TooltipActions,
};
