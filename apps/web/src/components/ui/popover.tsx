import {
  createPopoverController,
  Popover as PopoverPrimitive,
  PopoverClose as PopoverClosePrimitive,
  PopoverContent as PopoverContentPrimitive,
  PopoverTitle as PopoverTitlePrimitive,
  PopoverTrigger as PopoverTriggerPrimitive,
  type PopoverController,
  type PopoverOpenChangeReason,
} from "@ui-sdk/react/popover";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import {
  composeRefs,
  defaultPortalContainer,
  definedProps,
  isElementClippedByScrollAncestor,
  renderElement,
  toUiSdkAnchor,
  toUiSdkFinalFocus,
  toUiSdkInitialFocus,
  withCompatChangeDetails,
  withPopupTriggerAttrs,
  type CompatAnchor,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type CompatInitialFocus,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

import { OpenPopupRegistration, PopupActionsProvider } from "./open-popups";

interface PopoverHandle<Payload = unknown> {
  readonly controller: PopoverController<Payload>;
  open: (
    optionsOrTriggerId?: Parameters<PopoverController<Payload>["open"]>[0] | string,
  ) => ReturnType<PopoverController<Payload>["open"]>;
  close: PopoverController<Payload>["close"];
  toggle: PopoverController<Payload>["toggle"];
  isOpen: PopoverController<Payload>["isOpen"];
  getPayload: PopoverController<Payload>["getPayload"];
  focus: PopoverController<Payload>["focus"];
}

function PopoverCreateHandle<Payload = unknown>(): PopoverHandle<Payload> {
  const controller = createPopoverController<Payload>();
  return {
    controller,
    open(optionsOrTriggerId) {
      return controller.open(
        typeof optionsOrTriggerId === "string" ? undefined : optionsOrTriggerId,
      );
    },
    close: (...args) => controller.close(...args),
    toggle: (...args) => controller.toggle(...args),
    isOpen: () => controller.isOpen(),
    getPayload: () => controller.getPayload(),
    focus: () => controller.focus(),
  };
}

const PopoverTriggerElementContext = createContext<RefObject<HTMLElement | null> | null>(null);
const PopoverMetaContext = createContext<{
  readonly isControlled: boolean;
  readonly close: (event?: Event) => void;
} | null>(null);

interface PopoverActions {
  close: () => void;
  unmount: () => void;
}

function PopoverControlledInitialFocus({
  open,
  initialFocus,
  popupRef,
}: {
  open: boolean;
  initialFocus: CompatInitialFocus;
  popupRef: RefObject<HTMLDivElement | null>;
}) {
  const wasOpenRef = useRef(false);
  const runInitialFocus = useEffectEvent(() => {
    const focusTarget = initialFocus;
    if (focusTarget === undefined || focusTarget === false || focusTarget === "none") return;
    const popup = popupRef.current;
    if (!popup || !popup.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== popup && popup.contains(active)) return;
    if (typeof focusTarget === "function") {
      const result = focusTarget("keyboard");
      if (result instanceof HTMLElement && result.isConnected) {
        result.focus({ preventScroll: true });
      }
    } else if (typeof focusTarget === "string" && focusTarget !== "auto") {
      popup.querySelector<HTMLElement>(focusTarget)?.focus({ preventScroll: true });
    } else if (typeof focusTarget === "object" && "current" in focusTarget) {
      focusTarget.current?.focus({ preventScroll: true });
    } else if (focusTarget instanceof HTMLElement) {
      focusTarget.focus({ preventScroll: true });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs explicit initialFocus when a controlled Popover opens programmatically (where @ui-sdk/core skips focusOnMount)
  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open || prevOpen) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) runInitialFocus();
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  return null;
}

function PopoverAnchorVisibilitySync({
  popupRef,
  anchor,
}: {
  popupRef: RefObject<HTMLDivElement | null>;
  anchor: CompatAnchor;
}) {
  const triggerRef = use(PopoverTriggerElementContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- toggles data-anchor-hidden on the open popup DOM node when its anchor scrolls out of a clipping container
  useEffect(() => {
    const resolveAnchorEl = (): Element | null => {
      if (anchor instanceof Element) return anchor;
      if (anchor && typeof anchor === "object" && "current" in anchor) return anchor.current;
      return triggerRef?.current ?? null;
    };
    const update = () => {
      const popup = popupRef.current;
      const anchorEl = resolveAnchorEl();
      if (!popup || !anchorEl) return;
      popup.toggleAttribute("data-anchor-hidden", isElementClippedByScrollAncestor(anchorEl));
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [anchor, popupRef, triggerRef]);
  return null;
}

type PopoverProps<Payload = unknown> = Omit<
  UiSdkProps<typeof PopoverPrimitive>,
  "children" | "onOpenChange" | "controller"
> & {
  handle?: PopoverHandle<Payload> | PopoverController<Payload> | undefined;
  controller?: PopoverController<Payload> | undefined;
  triggerId?: string | undefined;
  actionsRef?: RefObject<PopoverActions | null> | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<PopoverOpenChangeReason>) => void)
    | undefined;
  children?: ReactNode | ((state: { payload: Payload | undefined }) => ReactNode);
};

function unwrapPopoverController<Payload>(
  handle: PopoverHandle<Payload> | PopoverController<Payload> | undefined,
): PopoverController<Payload> | undefined {
  if (!handle) return undefined;
  return "controller" in handle ? handle.controller : handle;
}

function Popover<Payload = unknown>({
  handle,
  controller: controllerProp,
  triggerId: _triggerId,
  actionsRef,
  onOpenChange,
  onPayloadChange,
  children,
  ...props
}: PopoverProps<Payload>) {
  const [localController] = useState(() => createPopoverController<Payload>());
  const controller = unwrapPopoverController(handle) ?? controllerProp ?? localController;
  const triggerElRef = useRef<HTMLElement | null>(null);
  const popupActionsRef = useRef<{ close: () => void } | null>(null);
  const [payload, setPayload] = useState<Payload | undefined>(() => controller.getPayload());

  useImperativeHandle(
    popupActionsRef,
    () => ({
      close: () => {
        controller.close();
      },
    }),
    [controller],
  );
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

  const primitiveProps = definedProps({
    ...props,
    controller,
    onOpenChange: onOpenChange
      ? (
          open: boolean,
          details: Parameters<NonNullable<UiSdkProps<typeof PopoverPrimitive>["onOpenChange"]>>[1],
        ) => {
          if (open) {
            setPayload(controller.getPayload());
          }
          onOpenChange(open, withCompatChangeDetails(details));
        }
      : typeof children === "function"
        ? (open: boolean) => {
            if (open) {
              setPayload(controller.getPayload());
            }
          }
        : undefined,
    onPayloadChange:
      onPayloadChange || typeof children === "function"
        ? (
            nextPayload: unknown,
            details: Parameters<
              NonNullable<UiSdkProps<typeof PopoverPrimitive>["onPayloadChange"]>
            >[1],
          ) => {
            setPayload(nextPayload as Payload | undefined);
            onPayloadChange?.(nextPayload, details);
          }
        : undefined,
  });

  return (
    <PopupActionsProvider value={popupActionsRef}>
      <PopoverMetaContext
        value={{
          isControlled: props.open !== undefined,
          close: (event) => {
            controller.close(event ? { reason: "outside-press", event } : undefined);
          },
        }}
      >
        <PopoverTriggerElementContext value={triggerElRef}>
          <PopoverPrimitive {...primitiveProps}>
            {typeof children === "function" ? children({ payload }) : children}
          </PopoverPrimitive>
        </PopoverTriggerElementContext>
      </PopoverMetaContext>
    </PopupActionsProvider>
  );
}

type PopoverTriggerProps<Payload = unknown> = Omit<
  UiSdkProps<typeof PopoverTriggerPrimitive>,
  "controller" | "payload"
> & {
  handle?: PopoverHandle<Payload> | PopoverController<Payload> | undefined;
  controller?: PopoverController<Payload> | undefined;
  payload?: Payload | undefined;
  nativeButton?: boolean | undefined;
  openOnHover?: boolean | undefined;
  delay?: number | undefined;
  closeDelay?: number | undefined;
};

function PopoverTrigger<Payload = unknown>({
  className,
  children,
  handle,
  controller: controllerProp,
  nativeButton: _nativeButton,
  openOnHover: _openOnHover,
  delay: _delay,
  closeDelay: _closeDelay,
  ref,
  render,
  ...props
}: PopoverTriggerProps<Payload>) {
  const triggerElRef = use(PopoverTriggerElementContext);
  const controller = unwrapPopoverController(handle) ?? controllerProp;
  const primitiveProps = definedProps({
    ...props,
    className,
    controller,
  });

  return (
    <PopoverTriggerPrimitive
      ref={composeRefs(triggerElRef ?? undefined, ref)}
      render={withPopupTriggerAttrs("popover-trigger", render)}
      {...primitiveProps}
    >
      {children}
    </PopoverTriggerPrimitive>
  );
}

const popoverPopupWidthClassName = {
  auto: "",
  sm: "w-64",
  md: "w-80",
  lg: "w-96",
} as const;

const popoverViewportPaddingClassName = {
  default: "py-4 [--viewport-inline-padding:--spacing(4)]",
  compact: "py-2 [--viewport-inline-padding:--spacing(3)]",
  none: "rounded-[calc(var(--radius-lg)-1px)] py-0 [--viewport-inline-padding:0px]",
} as const;

type PopoverPopupProps = Omit<
  UiSdkProps<typeof PopoverContentPrimitive>,
  "anchor" | "initialFocus" | "finalFocus"
> & {
  padding?: keyof typeof popoverViewportPaddingClassName | undefined;
  variant?: "default" | "panel" | undefined;
  collisionAvoidance?: unknown;
  tooltipStyle?: boolean | undefined;
  anchor?: CompatAnchor;
  initialFocus?: CompatInitialFocus;
  finalFocus?: CompatFinalFocus;
  width?: keyof typeof popoverPopupWidthClassName | undefined;
  touchBackdrop?: boolean | undefined;
};

function PopoverPopup({
  children,
  className,
  padding = "default",
  variant = "default",
  width = "auto",
  side = "bottom",
  align = "center",
  sideOffset = 4,
  alignOffset = 0,
  collisionAvoidance: _collisionAvoidance,
  tooltipStyle = false,
  keepMounted = false,
  anchor,
  initialFocus,
  finalFocus,
  touchBackdrop = false,
  ref,
  render,
  ...props
}: PopoverPopupProps) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const popoverMeta = use(PopoverMetaContext);
  const portalContainer = props.container ?? defaultPortalContainer();
  const primitiveProps = definedProps({
    ...props,
    align,
    alignOffset,
    anchor: toUiSdkAnchor(anchor),
    collisionPadding: variant === "panel" ? 0 : undefined,
    container: portalContainer,
    finalFocus: toUiSdkFinalFocus(finalFocus),
    initialFocus: toUiSdkInitialFocus(initialFocus),
    keepMounted,
    side,
    sideOffset,
  });

  return (
    <PopoverContentPrimitive
      ref={composeRefs(popupRef, ref)}
      className={cn(
        "relative flex max-h-(--available-height) max-w-(--available-width) origin-(--transform-origin) rounded-lg text-popover-foreground outline-none transition-[width,height,scale,opacity] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] has-data-[slot=calendar]:rounded-xl has-data-[slot=calendar]:before:rounded-[calc(var(--radius-xl)-1px)] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0 data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
        variant !== "panel" && "dropdown-glass",
        // Without it, Chromium re-snaps text after the scale-in at fractional zoom, so hovered rows jump a pixel.
        "will-change-[scale]",
        // Electron drag hit-testing ignores z-index; popups over a drag region would swallow hover.
        "[-webkit-app-region:no-drag]",
        tooltipStyle &&
          "w-fit rounded-md text-xs shadow-md/5 before:rounded-[calc(var(--radius-md)-1px)]",
        !tooltipStyle &&
          variant !== "panel" &&
          "shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
        width !== "auto" && ["max-w-[calc(100vw-2rem)]", popoverPopupWidthClassName[width]],
        variant === "panel" &&
          "w-[min(calc(var(--thread-details-panel-width)+--spacing(4)),calc(var(--anchor-width)---spacing(2)))] overflow-visible rounded-none border-0 bg-transparent shadow-none before:hidden [backdrop-filter:none] [-webkit-backdrop-filter:none]",
        className,
      )}
      render={(contentProps, state) =>
        renderElement(
          "div",
          {
            ...contentProps,
            "data-slot": "popover-popup",
            children: (
              <>
                {touchBackdrop && state.open && portalContainer
                  ? createPortal(
                      // On touch, the backdrop consumes outside taps so closing cannot also activate the control beneath.
                      <div
                        aria-hidden="true"
                        className="fixed inset-0 z-[129] hidden pointer-coarse:block"
                        data-slot="popover-backdrop"
                        onPointerDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          popoverMeta?.close(event.nativeEvent);
                        }}
                      />,
                      portalContainer,
                    )
                  : null}
                {initialFocus !== undefined && popoverMeta?.isControlled ? (
                  <PopoverControlledInitialFocus
                    open={state.open}
                    initialFocus={initialFocus}
                    popupRef={popupRef}
                  />
                ) : null}
                {contentProps.children as ReactNode}
              </>
            ),
          },
          render,
          state,
        )
      }
      {...primitiveProps}
    >
      {keepMounted ? null : <OpenPopupRegistration />}
      <PopoverAnchorVisibilitySync popupRef={popupRef} anchor={anchor} />
      <div className="contents" data-slot="popover-positioner">
        <div
          className={cn(
            "relative size-full max-h-(--available-height) overflow-clip px-(--viewport-inline-padding) has-data-[slot=calendar]:p-2",
            tooltipStyle && padding === "default"
              ? "py-1 [--viewport-inline-padding:--spacing(2)]"
              : popoverViewportPaddingClassName[padding],
            !tooltipStyle && "overflow-y-auto",
            variant === "panel" && "overflow-visible py-2 [--viewport-inline-padding:--spacing(2)]",
          )}
          data-slot="popover-viewport"
        >
          {children}
        </div>
      </div>
    </PopoverContentPrimitive>
  );
}

function PopoverClose(props: UiSdkProps<typeof PopoverClosePrimitive>) {
  return <PopoverClosePrimitive data-slot="popover-close" {...definedProps(props)} />;
}

function PopoverTitle({ className, ...props }: UiSdkProps<typeof PopoverTitlePrimitive>) {
  return (
    <PopoverTitlePrimitive
      className={cn("font-semibold text-sm leading-none", className)}
      data-slot="popover-title"
      {...definedProps(props)}
    />
  );
}

export {
  PopoverCreateHandle,
  Popover,
  PopoverTrigger,
  PopoverPopup,
  PopoverPopup as PopoverContent,
  PopoverTitle,
  PopoverClose,
  type PopoverActions,
};
