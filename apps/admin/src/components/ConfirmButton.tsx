import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { ErrorNotice } from "./QueryState";
import { Button, type ButtonProps } from "./ui/button";
import {
  DIALOG_BACKDROP,
  DIALOG_DESCRIPTION,
  DIALOG_FOOTER,
  DIALOG_HEADER,
  DIALOG_PANEL,
  DIALOG_POPUP,
  DIALOG_TITLE,
  DIALOG_VIEWPORT,
} from "./ui/dialog-styles";
import { toast } from "./ui/toast";

/** A button whose action runs only once confirmed. A refusal stays in the dialog. */
export function ConfirmButton({
  label,
  accessibleLabel,
  title,
  description,
  successMessage,
  onConfirm,
  children,
  ...button
}: {
  readonly label: string;
  /** Names the row it acts on, for readers who hear the button alone. */
  readonly accessibleLabel: string;
  readonly title: string;
  readonly description: ReactNode;
  readonly successMessage: string;
  /** Receives the fields passed as `children`. */
  readonly onConfirm: (fields: FormData) => Promise<unknown>;
  readonly children?: ReactNode;
} & Pick<ButtonProps, "variant" | "disabled">) {
  const [open, setOpen] = useState(false);
  const action = useMutation({
    mutationFn: onConfirm,
    // Not on `mutate`, whose callbacks are lost when the refreshed page no longer has this row.
    onSuccess: () => toast.success(successMessage),
  });
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next) action.reset();
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger render={<Button size="sm" aria-label={accessibleLabel} {...button} />}>
        {label}
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className={DIALOG_BACKDROP} />
        <AlertDialog.Viewport className={DIALOG_VIEWPORT}>
          <AlertDialog.Popup className={DIALOG_POPUP}>
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                action.mutate(new FormData(event.currentTarget), {
                  onSuccess: () => setOpen(false),
                });
              }}
            >
              <div className={DIALOG_HEADER}>
                <AlertDialog.Title className={DIALOG_TITLE}>{title}</AlertDialog.Title>
                <AlertDialog.Description className={DIALOG_DESCRIPTION}>
                  {description}
                </AlertDialog.Description>
              </div>
              {(children || action.isError) && (
                <div className={DIALOG_PANEL}>
                  {children}
                  {action.isError && <ErrorNotice error={action.error} />}
                </div>
              )}
              <div className={DIALOG_FOOTER}>
                <AlertDialog.Close render={<Button />}>Cancel</AlertDialog.Close>
                <Button
                  type="submit"
                  variant={button.variant === "danger" ? "destructive" : "primary"}
                  disabled={action.isPending}
                >
                  {label}
                </Button>
              </div>
            </form>
          </AlertDialog.Popup>
        </AlertDialog.Viewport>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
