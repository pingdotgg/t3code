import {
  AlertDialog as AlertDialogPrimitive,
  AlertDialogBackdrop as AlertDialogBackdropPrimitive,
  AlertDialogClose as AlertDialogClosePrimitive,
  AlertDialogContent as AlertDialogContentPrimitive,
  AlertDialogDescription as AlertDialogDescriptionPrimitive,
  AlertDialogTitle as AlertDialogTitlePrimitive,
  createAlertDialogController,
  type AlertDialogController,
  type AlertDialogOpenChangeReason,
} from "@ui-sdk/react/alert-dialog";
import type { DialogOpenChangeDetails } from "@ui-sdk/react/dialog";
import {
  createContext,
  use,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import {
  ControlledOpenContext,
  DialogAction,
  DialogOpenSourceContext,
  renderRetainedPopup,
  useDialogActionInitialFocus,
  type DialogActions,
} from "~/components/ui/dialog";
import {
  DIALOG_BACKDROP_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_POPUP_CLASS,
} from "~/components/ui/dialog-styles";
import {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  definedProps,
  FinalFocusTrackerContext,
  toUiSdkInitialFocus,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type CompatInitialFocus,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

const AlertDialogPortalContainerSetterContext = createContext<
  ((container: DocumentFragment | Element | null | undefined) => void) | null
>(null);

type AlertDialogProps = Omit<UiSdkProps<typeof AlertDialogPrimitive>, "onOpenChange"> & {
  actionsRef?: RefObject<DialogActions | null> | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<AlertDialogOpenChangeReason>) => void)
    | undefined;
};

function AlertDialog({
  actionsRef,
  controller: controllerProp,
  container: containerProp,
  onOpenChange,
  ...props
}: AlertDialogProps) {
  const [localController] = useState(() => createAlertDialogController());
  const [finalFocusTracker] = useState(createFinalFocusTracker);
  const [popupContainer, setPopupContainer] = useState<
    DocumentFragment | Element | null | undefined
  >(undefined);
  const controller: AlertDialogController = controllerProp ?? localController;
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
    container: popupContainer ?? containerProp,
    controller,
  });

  return (
    <ControlledOpenContext value={props.open}>
      <DialogOpenSourceContext value={() => openSourceRef.current}>
        <AlertDialogPortalContainerSetterContext value={setPopupContainer}>
          <FinalFocusTrackerContext value={finalFocusTracker}>
            <CaptureActiveBeforeOpen
              open={props.open ?? props.defaultOpen}
              tracker={finalFocusTracker}
            />
            <AlertDialogPrimitive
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
                onOpenChange?.(
                  open,
                  withCompatChangeDetails(
                    details,
                  ) as CompatChangeDetails<AlertDialogOpenChangeReason>,
                );
                if (!open && !details.canceled) {
                  if (props.open !== undefined) {
                    finalFocusTracker.recordCloseRequest(details);
                  } else {
                    finalFocusTracker.runOnClose(details);
                  }
                }
              }}
            />
          </FinalFocusTrackerContext>
        </AlertDialogPortalContainerSetterContext>
      </DialogOpenSourceContext>
    </ControlledOpenContext>
  );
}

function AlertDialogPortal({
  children,
}: {
  children?: ReactNode;
  container?: DocumentFragment | Element | null | undefined;
}) {
  return <>{children}</>;
}

function AlertDialogBackdrop({
  className,
  render,
  ...props
}: UiSdkProps<typeof AlertDialogBackdropPrimitive> & { forceRender?: boolean | undefined }) {
  const { forceRender: _forceRender, ...rest } = props;
  return (
    <AlertDialogBackdropPrimitive
      className={cn(DIALOG_BACKDROP_CLASS, className)}
      render={withDataSlot("alert-dialog-backdrop", render)}
      {...definedProps(rest)}
    />
  );
}

function AlertDialogViewport({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4",
        className,
      )}
      data-slot="alert-dialog-viewport"
      {...props}
    />
  );
}

type AlertDialogPopupProps = Omit<
  UiSdkProps<typeof AlertDialogContentPrimitive>,
  "initialFocus" | "finalFocus"
> & {
  bottomStickOnMobile?: boolean | undefined;
  portalContainer?: DocumentFragment | Element | null | undefined;
  initialFocus?: CompatInitialFocus;
  finalFocus?: CompatFinalFocus;
};

function AlertDialogPopup({
  className,
  bottomStickOnMobile = true,
  portalContainer,
  initialFocus: initialFocusProp,
  finalFocus: finalFocusProp,
  ref,
  render,
  ...props
}: AlertDialogPopupProps) {
  const finalFocusTracker = use(FinalFocusTrackerContext);
  const setPortalContainer = use(AlertDialogPortalContainerSetterContext);
  const { popupRef, initialFocus: defaultInitialFocus } = useDialogActionInitialFocus();
  const resolvedInitialFocus =
    initialFocusProp !== undefined ? toUiSdkInitialFocus(initialFocusProp) : defaultInitialFocus;
  const resolvedFinalFocus = useCompatFinalFocus(finalFocusProp, finalFocusTracker);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs legacy popup portalContainer to AlertDialog root so backdrop and content share the same portal container
  useLayoutEffect(() => {
    setPortalContainer?.(portalContainer);
    return () => {
      setPortalContainer?.(undefined);
    };
  }, [portalContainer, setPortalContainer]);

  const primitiveProps = definedProps({
    ...props,
    container: portalContainer,
    finalFocus: resolvedFinalFocus,
    initialFocus: resolvedInitialFocus,
  });

  return (
    <>
      <AlertDialogBackdrop />
      <AlertDialogContentPrimitive
        ref={composeRefs(
          popupRef,
          (node) => {
            finalFocusTracker?.setPopup(node);
          },
          ref,
        )}
        className={cn(
          DIALOG_POPUP_CLASS,
          "max-h-[calc(100dvh-2rem)] max-w-lg text-popover-foreground",
          bottomStickOnMobile && DIALOG_MOBILE_SHEET_CLASS,
          className,
        )}
        render={renderRetainedPopup("alert-dialog-popup", render)}
        {...primitiveProps}
      />
    </>
  );
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-h-0 flex-col gap-2 p-6 text-center max-sm:pb-4 sm:text-left",
        className,
      )}
      data-slot="alert-dialog-header"
      {...props}
    />
  );
}

function AlertDialogFooter({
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
        variant === "bare" && "pb-6",
        className,
      )}
      data-slot="alert-dialog-footer"
      {...props}
    />
  );
}

function AlertDialogTitle({ className, ...props }: UiSdkProps<typeof AlertDialogTitlePrimitive>) {
  return (
    <AlertDialogTitlePrimitive
      className={cn("wrap-anywhere shrink-0 font-semibold text-xl leading-snug", className)}
      data-slot="alert-dialog-title"
      {...definedProps(props)}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: UiSdkProps<typeof AlertDialogDescriptionPrimitive>) {
  return (
    <AlertDialogDescriptionPrimitive
      className={cn(
        "wrap-anywhere max-h-[min(24rem,60dvh)] min-h-0 overflow-y-auto overscroll-contain text-muted-foreground text-sm select-text",
        className,
      )}
      data-slot="alert-dialog-description"
      {...definedProps(props)}
    />
  );
}

function AlertDialogClose(props: UiSdkProps<typeof AlertDialogClosePrimitive>) {
  return <AlertDialogClosePrimitive data-slot="alert-dialog-close" {...definedProps(props)} />;
}

export {
  AlertDialog,
  AlertDialogPortal,
  AlertDialogBackdrop,
  AlertDialogBackdrop as AlertDialogOverlay,
  AlertDialogPopup,
  AlertDialogPopup as AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogClose,
  DialogAction as AlertDialogAction,
  AlertDialogViewport,
};
