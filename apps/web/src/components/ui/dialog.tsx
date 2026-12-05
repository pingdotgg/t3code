import {
  createDialogController,
  Dialog as DialogPrimitive,
  DialogBackdrop as DialogBackdropPrimitive,
  DialogClose as DialogClosePrimitive,
  DialogContent as DialogContentPrimitive,
  DialogDescription as DialogDescriptionPrimitive,
  DialogTitle as DialogTitlePrimitive,
  DialogTrigger as DialogTriggerPrimitive,
  type DialogController,
  type DialogOpenChangeDetails,
  type DialogOpenChangeReason,
} from "@ui-sdk/react/dialog";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button, type ButtonSize, type ButtonVariant } from "~/components/ui/button";
import {
  DIALOG_BACKDROP_CLASS,
  DIALOG_MEDIA_BACKDROP_CLASS,
  DIALOG_MEDIA_POPUP_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_POPUP_CLASS,
} from "~/components/ui/dialog-styles";
import {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  definedProps,
  FinalFocusTrackerContext,
  renderElement,
  toUiSdkInitialFocus,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type CompatInitialFocus,
  type RenderProp,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";

const ControlledOpenContext = createContext<boolean | undefined>(undefined);
const DialogMountedOpenContext = createContext<boolean>(false);
const DialogOpenSourceContext = createContext<() => string>(() => "keyboard");

interface DialogActions {
  close: () => void;
  unmount: () => void;
}

type DialogChangeReason = DialogOpenChangeReason | "imperative-action";

function ensureDialogPopoverDefaults(doc: Document) {
  const styleId = "wrapper-dialog-popover-defaults";
  if (doc.getElementById(styleId)) return;
  const style = doc.createElement("style");
  style.id = styleId;
  style.textContent =
    '@layer ui-sdk { :where([data-slot="dialog-popup"][data-variant="default"][popover]) { max-height: calc(100dvh - 2rem); max-width: min(32rem, calc(100vw - 2rem)); overflow-y: auto; } }';
  doc.head.append(style);
}

function RetainedWhileClosed({ open, children }: { open: boolean; children: ReactNode }) {
  const controlledOpen = use(ControlledOpenContext);
  const isOpen = open && controlledOpen !== false;
  const [retained, setRetained] = useState(children);
  if (isOpen && retained !== children) {
    setRetained(children);
  }
  return isOpen ? children : retained;
}

function renderRetainedPopup<State extends { open: boolean }>(
  slot: string,
  userRender?: RenderProp<State>,
): RenderProp<State> {
  return (props, state) => {
    const wrappedChildren = (
      <RetainedWhileClosed open={state.open}>{props.children as ReactNode}</RetainedWhileClosed>
    );
    return renderElement(
      "div",
      { ...props, "data-slot": slot, children: wrappedChildren },
      userRender,
      state,
    );
  };
}

type DialogProps = Omit<UiSdkProps<typeof DialogPrimitive>, "onOpenChange"> & {
  actionsRef?: RefObject<DialogActions | null> | undefined;
  disablePointerDismissal?: boolean | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<DialogOpenChangeReason>) => void)
    | undefined;
};

function Dialog({
  actionsRef,
  controller: controllerProp,
  disablePointerDismissal,
  closeOnOutsidePress,
  onOpenChange,
  ...props
}: DialogProps) {
  const [localController] = useState(() => createDialogController());
  const [finalFocusTracker] = useState(createFinalFocusTracker);
  const [mountedOpen, setMountedOpen] = useState(
    () => props.open === true || props.defaultOpen === true,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a zero-specificity @layer ui-sdk popover fallback for browser tests that render Dialog without index.css
  useLayoutEffect(() => {
    ensureDialogPopoverDefaults(document);
  }, []);
  const controller: DialogController = controllerProp ?? localController;
  const openSourceRef = useRef<string>("keyboard");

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
    closeOnOutsidePress: disablePointerDismissal ? false : closeOnOutsidePress,
  });

  return (
    <ControlledOpenContext value={props.open}>
      <DialogMountedOpenContext value={mountedOpen}>
        <DialogOpenSourceContext value={() => openSourceRef.current}>
          <FinalFocusTrackerContext value={finalFocusTracker}>
            <CaptureActiveBeforeOpen
              open={props.open ?? props.defaultOpen}
              tracker={finalFocusTracker}
            />
            <DialogPrimitive
              {...primitiveProps}
              onOpenChange={(open: boolean, details: DialogOpenChangeDetails) => {
                if (open) {
                  finalFocusTracker.capture(
                    document.activeElement instanceof HTMLElement ? document.activeElement : null,
                  );
                  const isTouchEvent =
                    details.event !== undefined &&
                    "pointerType" in details.event &&
                    details.event.pointerType === "touch";
                  openSourceRef.current = isTouchEvent ? "touch" : details.source;
                }
                onOpenChange?.(open, withCompatChangeDetails(details));
                if (!open && !details.canceled) {
                  if (mountedOpen) setMountedOpen(false);
                  if (props.open !== undefined) {
                    finalFocusTracker.recordCloseRequest(details);
                  } else {
                    finalFocusTracker.runOnClose(details);
                  }
                }
              }}
            />
          </FinalFocusTrackerContext>
        </DialogOpenSourceContext>
      </DialogMountedOpenContext>
    </ControlledOpenContext>
  );
}

function useDialogActionInitialFocus() {
  const popupRef = useRef<HTMLDivElement>(null);
  const getOpenSource = use(DialogOpenSourceContext);
  const initialFocus = () => {
    const popup = popupRef.current;
    if (getOpenSource() === "touch") return popup;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (popup && active instanceof HTMLElement && active !== popup && popup.contains(active)) {
      return active;
    }
    const action = popup?.querySelector<HTMLElement>(
      '[data-slot="dialog-action"]:not(:disabled):not([aria-disabled="true"])',
    );
    if (action) return action;
    return (
      popup?.querySelector<HTMLElement>(
        'button:not(:disabled):not([aria-disabled="true"]), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ) ?? undefined
    );
  };
  return { popupRef, initialFocus };
}

function DialogPortal({
  children,
}: {
  children?: ReactNode;
  container?: unknown;
  keepMounted?: boolean;
}) {
  return <>{children}</>;
}

function DialogTrigger(props: UiSdkProps<typeof DialogTriggerPrimitive>) {
  return <DialogTriggerPrimitive data-slot="dialog-trigger" {...definedProps(props)} />;
}

function DialogClose(props: UiSdkProps<typeof DialogClosePrimitive>) {
  return <DialogClosePrimitive data-slot="dialog-close" {...definedProps(props)} />;
}

function DialogBackdrop({
  className,
  variant = "default",
  render,
  ...props
}: UiSdkProps<typeof DialogBackdropPrimitive> & {
  variant?: "default" | "media" | undefined;
  forceRender?: boolean | undefined;
}) {
  const { forceRender: _forceRender, ...rest } = props;
  return (
    <DialogBackdropPrimitive
      className={cn(
        variant === "media" ? DIALOG_MEDIA_BACKDROP_CLASS : DIALOG_BACKDROP_CLASS,
        className,
      )}
      render={withDataSlot("dialog-backdrop", render)}
      {...definedProps(rest)}
    />
  );
}

function DialogViewport({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]",
        className,
      )}
      data-slot="dialog-viewport"
      {...props}
    />
  );
}

type DialogPopupProps = Omit<
  UiSdkProps<typeof DialogContentPrimitive>,
  "initialFocus" | "finalFocus"
> & {
  showCloseButton?: boolean | undefined;
  closeButtonSize?: ButtonSize | undefined;
  bottomStickOnMobile?: boolean | undefined;
  variant?: "default" | "media" | undefined;
  mediaControlsPlacement?: "inside" | "outside" | undefined;
  initialFocus?: CompatInitialFocus;
  finalFocus?: CompatFinalFocus;
};

function DialogPopup({
  className,
  children,
  showCloseButton = true,
  closeButtonSize = "icon",
  bottomStickOnMobile = true,
  variant = "default",
  mediaControlsPlacement = "outside",
  initialFocus: initialFocusProp,
  finalFocus: finalFocusProp,
  ref,
  render,
  style,
  ...props
}: DialogPopupProps) {
  const gt = useGT();
  const mountedOpen = use(DialogMountedOpenContext);
  const finalFocusTracker = use(FinalFocusTrackerContext);
  const { popupRef, initialFocus: defaultInitialFocus } = useDialogActionInitialFocus();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const resolvedInitialFocus =
    initialFocusProp !== undefined ? toUiSdkInitialFocus(initialFocusProp) : defaultInitialFocus;
  const resolvedFinalFocus = useCompatFinalFocus(finalFocusProp, finalFocusTracker);

  const primitiveProps = definedProps({
    ...props,
    finalFocus: resolvedFinalFocus,
    initialFocus: resolvedInitialFocus,
    style:
      variant === "media"
        ? ({
            "--media-dialog-titlebar-height": `${nativeTitlebarHeight}px`,
            ...style,
          } as CSSProperties)
        : style,
  });

  return (
    <>
      <DialogBackdrop className={variant === "media" ? "z-[60]" : undefined} variant={variant} />
      <DialogContentPrimitive
        ref={composeRefs(
          popupRef,
          (node) => {
            finalFocusTracker?.setPopup(node);
          },
          ref,
        )}
        className={cn(
          variant === "media" ? DIALOG_MEDIA_POPUP_CLASS : DIALOG_POPUP_CLASS,
          mountedOpen && "data-starting-style:scale-100 data-starting-style:opacity-100",
          "text-popover-foreground",
          variant === "default" &&
            "max-h-[calc(100dvh-2rem)] max-w-[min(32rem,calc(100vw-2rem))] overflow-y-auto",
          bottomStickOnMobile && variant === "default" && DIALOG_MOBILE_SHEET_CLASS,
          variant === "media" &&
            "z-[60] pb-6 pt-[calc(var(--media-dialog-titlebar-height,0px)+1.5rem)]",
          variant === "media" &&
            mediaControlsPlacement === "inside" &&
            "pt-[min(calc(var(--media-dialog-titlebar-height,0px)+1.5rem),50dvh)]",
          className,
        )}
        data-variant={variant}
        render={renderRetainedPopup("dialog-popup", render)}
        {...primitiveProps}
      >
        {children}
        {showCloseButton && (
          <DialogClosePrimitive
            aria-label={gt({ context: "button, closes the dialog" })`Close`}
            className="absolute end-2 top-2"
            render={<Button size={closeButtonSize} variant="ghost" />}
          >
            <XIcon />
          </DialogClosePrimitive>
        )}
      </DialogContentPrimitive>
    </>
  );
}

type DialogActionProps = Omit<React.ComponentProps<typeof Button>, "variant"> & {
  variant?: Exclude<ButtonVariant, `${string}destructive${string}`>;
};

function DialogAction(props: DialogActionProps) {
  return <Button data-slot="dialog-action" {...props} />;
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pb-3 max-sm:pb-4",
        className,
      )}
      data-slot="dialog-header"
      {...props}
    />
  );
}

function DialogFooter({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & {
  variant?: "default" | "bare";
}) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 px-6 sm:flex-row sm:flex-wrap sm:justify-end sm:rounded-b-[calc(var(--radius-2xl)-1px)]",
        variant === "default" && "border-t bg-muted/72 py-4",
        variant === "bare" && "py-4",
        className,
      )}
      data-slot="dialog-footer"
      {...props}
    />
  );
}

function DialogTitle({ className, ...props }: UiSdkProps<typeof DialogTitlePrimitive>) {
  return (
    <DialogTitlePrimitive
      className={cn("wrap-anywhere font-semibold text-xl leading-snug", className)}
      data-slot="dialog-title"
      {...definedProps(props)}
    />
  );
}

function DialogDescription({ className, ...props }: UiSdkProps<typeof DialogDescriptionPrimitive>) {
  return (
    <DialogDescriptionPrimitive
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="dialog-description"
      {...definedProps(props)}
    />
  );
}

function DialogPanel({
  className,
  scrollFade = true,
  ...props
}: React.ComponentProps<"div"> & { scrollFade?: boolean }) {
  return (
    <ScrollArea scrollFade={scrollFade}>
      <div
        className={cn(
          "space-y-4 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-header])]:pt-1 in-[[data-slot=dialog-popup]:has([data-slot=dialog-footer]:not(.border-t))]:pb-1",
          className,
        )}
        data-slot="dialog-panel"
        {...props}
      />
    </ScrollArea>
  );
}

export {
  ControlledOpenContext,
  DialogOpenSourceContext,
  renderRetainedPopup,
  Dialog,
  DialogTrigger,
  DialogPortal,
  DialogClose,
  DialogAction,
  useDialogActionInitialFocus,
  DialogBackdrop,
  DialogBackdrop as DialogOverlay,
  DialogPopup,
  DialogPopup as DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogViewport,
  type DialogActions,
  type DialogChangeReason,
};
