import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { useRender } from "@base-ui/react/use-render";

import { cn } from "~/lib/utils";
import {
  DIALOG_BACKDROP_CLASS,
  DIALOG_DESCRIPTION_CLASS,
  DIALOG_FOOTER_BORDER_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_HEADER_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_POPUP_CLASS,
  DIALOG_POPUP_PLACEMENT_CLASS,
  DIALOG_SIZE_CLASS,
  DIALOG_TITLE_CLASS,
  DIALOG_VIEWPORT_CLASS,
  DIALOG_VIEWPORT_MOBILE_SHEET_CLASS,
  type DialogSize,
} from "~/components/ui/dialog-styles";
import {
  ControlledOpenContext,
  DialogAction,
  renderRetainedPopup,
  useDialogActionInitialFocus,
} from "~/components/ui/dialog";
import { PopupActionsProvider, usePopupActionsRef } from "./open-popups";
import { usePortalContainer } from "./portal-container";

function AlertDialog<Payload>(props: AlertDialogPrimitive.Root.Props<Payload>) {
  const actionsRef = usePopupActionsRef(props.actionsRef);
  return (
    <ControlledOpenContext value={props.open}>
      <PopupActionsProvider value={actionsRef}>
        <AlertDialogPrimitive.Root {...props} actionsRef={actionsRef} />
      </PopupActionsProvider>
    </ControlledOpenContext>
  );
}

const AlertDialogPortal = AlertDialogPrimitive.Portal;

function AlertDialogBackdrop({ className, ...props }: AlertDialogPrimitive.Backdrop.Props) {
  return (
    <AlertDialogPrimitive.Backdrop
      forceRender
      className={cn(DIALOG_BACKDROP_CLASS, className)}
      data-slot="alert-dialog-backdrop"
      {...props}
    />
  );
}

function AlertDialogViewport({ className, ...props }: AlertDialogPrimitive.Viewport.Props) {
  return (
    <AlertDialogPrimitive.Viewport
      className={cn(DIALOG_VIEWPORT_CLASS, className)}
      data-slot="alert-dialog-viewport"
      {...props}
    />
  );
}

function AlertDialogPopup({
  className,
  bottomStickOnMobile = true,
  size = "lg",
  portalContainer,
  ...props
}: AlertDialogPrimitive.Popup.Props & {
  bottomStickOnMobile?: boolean;
  size?: DialogSize;
  portalContainer?: AlertDialogPrimitive.Portal.Props["container"];
}) {
  const inheritedContainer = usePortalContainer();
  const { popupRef, initialFocus } = useDialogActionInitialFocus();
  const popup = useRender({
    ref: popupRef,
    render: (
      <AlertDialogPrimitive.Popup
        className={cn(
          DIALOG_POPUP_CLASS,
          DIALOG_POPUP_PLACEMENT_CLASS,
          DIALOG_SIZE_CLASS[size],
          bottomStickOnMobile && DIALOG_MOBILE_SHEET_CLASS,
          className,
        )}
        data-slot="alert-dialog-popup"
        initialFocus={initialFocus}
        render={renderRetainedPopup}
        {...props}
      />
    ),
  });
  return (
    <AlertDialogPortal container={portalContainer ?? inheritedContainer}>
      <AlertDialogBackdrop />
      <AlertDialogViewport
        className={cn(bottomStickOnMobile && DIALOG_VIEWPORT_MOBILE_SHEET_CLASS)}
      >
        {popup}
      </AlertDialogViewport>
    </AlertDialogPortal>
  );
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      // min-h-0 lets a long description scroll instead of pushing the footer away.
      className={cn(DIALOG_HEADER_CLASS, "min-h-0 text-center sm:text-start", className)}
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
        DIALOG_FOOTER_CLASS,
        variant === "default" ? DIALOG_FOOTER_BORDER_CLASS : "pb-6",
        className,
      )}
      data-slot="alert-dialog-footer"
      {...props}
    />
  );
}

function AlertDialogTitle({ className, ...props }: AlertDialogPrimitive.Title.Props) {
  return (
    <AlertDialogPrimitive.Title
      className={cn(DIALOG_TITLE_CLASS, "shrink-0", className)}
      data-slot="alert-dialog-title"
      {...props}
    />
  );
}

function AlertDialogDescription({ className, ...props }: AlertDialogPrimitive.Description.Props) {
  return (
    <AlertDialogPrimitive.Description
      className={cn(
        DIALOG_DESCRIPTION_CLASS,
        "wrap-anywhere max-h-[min(24rem,60dvh)] min-h-0 overflow-y-auto overscroll-contain select-text",
        className,
      )}
      data-slot="alert-dialog-description"
      {...props}
    />
  );
}

function AlertDialogClose(props: AlertDialogPrimitive.Close.Props) {
  return <AlertDialogPrimitive.Close data-slot="alert-dialog-close" {...props} />;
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
