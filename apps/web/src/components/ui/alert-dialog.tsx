import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { useRender } from "@base-ui/react/use-render";

import { cn } from "~/lib/utils";
import {
  DIALOG_BACKDROP_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_POPUP_CLASS,
} from "~/components/ui/dialog-styles";
import {
  ControlledOpenContext,
  DialogAction,
  renderRetainedPopup,
  useDialogActionInitialFocus,
} from "~/components/ui/dialog";
import { definePluginComponent } from "~/plugins/features";

const AlertDialogBackdrop = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogBackdrop",
  PluginOriginalAlertDialogBackdrop,
);
const AlertDialogViewport = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogViewport",
  PluginOriginalAlertDialogViewport,
);
const AlertDialogPopup = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogPopup",
  PluginOriginalAlertDialogPopup,
);
const AlertDialogHeader = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogHeader",
  PluginOriginalAlertDialogHeader,
);
const AlertDialogFooter = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogFooter",
  PluginOriginalAlertDialogFooter,
);
const AlertDialogTitle = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogTitle",
  PluginOriginalAlertDialogTitle,
);
const AlertDialogDescription = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogDescription",
  PluginOriginalAlertDialogDescription,
);
const AlertDialogClose = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogClose",
  PluginOriginalAlertDialogClose,
);
const AlertDialog = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialog",
  PluginOriginalAlertDialog,
);

function PluginOriginalAlertDialog<Payload>(props: AlertDialogPrimitive.Root.Props<Payload>) {
  return (
    <ControlledOpenContext value={props.open}>
      <AlertDialogPrimitive.Root {...props} />
    </ControlledOpenContext>
  );
}

const PluginOriginalAlertDialogPortal = AlertDialogPrimitive.Portal;
const AlertDialogPortal = definePluginComponent(
  "component:components/ui/alert-dialog/AlertDialogPortal",
  PluginOriginalAlertDialogPortal,
);

function PluginOriginalAlertDialogBackdrop({
  className,
  ...props
}: AlertDialogPrimitive.Backdrop.Props) {
  return (
    <AlertDialogPrimitive.Backdrop
      forceRender
      className={cn(DIALOG_BACKDROP_CLASS, className)}
      data-slot="alert-dialog-backdrop"
      {...props}
    />
  );
}

function PluginOriginalAlertDialogViewport({
  className,
  ...props
}: AlertDialogPrimitive.Viewport.Props) {
  return (
    <AlertDialogPrimitive.Viewport
      className={cn(
        "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4",
        className,
      )}
      data-slot="alert-dialog-viewport"
      {...props}
    />
  );
}

function PluginOriginalAlertDialogPopup({
  className,
  bottomStickOnMobile = true,
  portalContainer,
  ...props
}: AlertDialogPrimitive.Popup.Props & {
  bottomStickOnMobile?: boolean;
  portalContainer?: AlertDialogPrimitive.Portal.Props["container"];
}) {
  const { popupRef, initialFocus } = useDialogActionInitialFocus();
  const popup = useRender({
    ref: popupRef,
    render: (
      <AlertDialogPrimitive.Popup
        className={cn(
          DIALOG_POPUP_CLASS,
          "row-start-2 max-h-full max-w-lg text-popover-foreground",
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
    <AlertDialogPortal container={portalContainer}>
      <AlertDialogBackdrop />
      <AlertDialogViewport
        className={cn(bottomStickOnMobile && "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12")}
      >
        {popup}
      </AlertDialogViewport>
    </AlertDialogPortal>
  );
}

function PluginOriginalAlertDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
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

function PluginOriginalAlertDialogFooter({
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

function PluginOriginalAlertDialogTitle({ className, ...props }: AlertDialogPrimitive.Title.Props) {
  return (
    <AlertDialogPrimitive.Title
      className={cn("wrap-anywhere shrink-0 font-semibold text-xl leading-snug", className)}
      data-slot="alert-dialog-title"
      {...props}
    />
  );
}

function PluginOriginalAlertDialogDescription({
  className,
  ...props
}: AlertDialogPrimitive.Description.Props) {
  return (
    <AlertDialogPrimitive.Description
      className={cn(
        "wrap-anywhere max-h-[min(24rem,60dvh)] min-h-0 overflow-y-auto overscroll-contain text-muted-foreground text-sm select-text",
        className,
      )}
      data-slot="alert-dialog-description"
      {...props}
    />
  );
}

function PluginOriginalAlertDialogClose(props: AlertDialogPrimitive.Close.Props) {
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
