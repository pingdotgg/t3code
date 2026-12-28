import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { ErrorNotice } from "./QueryState";
import { Button, type ButtonProps } from "./ui/button";

/** A button whose action runs only once confirmed. A refusal stays in the dialog. */
export function ConfirmButton({
  label,
  accessibleLabel,
  title,
  description,
  onConfirm,
  children,
  ...button
}: {
  readonly label: string;
  /** Names the row it acts on, for readers who hear the button alone. */
  readonly accessibleLabel: string;
  readonly title: string;
  readonly description: ReactNode;
  /** Receives the fields passed as `children`. */
  readonly onConfirm: (fields: FormData) => Promise<unknown>;
  readonly children?: ReactNode;
} & Pick<ButtonProps, "variant" | "disabled">) {
  const [open, setOpen] = useState(false);
  const action = useMutation({ mutationFn: onConfirm });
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
        <AlertDialog.Backdrop className="fixed inset-0 z-40 bg-black/50" />
        <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-40 w-[min(28rem,calc(100vw-2rem))] -translate-1/2 rounded-lg border border-border bg-panel p-5 text-foreground shadow-xl outline-none">
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              action.mutate(new FormData(event.currentTarget), {
                onSuccess: () => setOpen(false),
              });
            }}
          >
            <div className="flex flex-col gap-1.5">
              <AlertDialog.Title className="text-base font-semibold wrap-break-word">
                {title}
              </AlertDialog.Title>
              <AlertDialog.Description className="text-muted-foreground">
                {description}
              </AlertDialog.Description>
            </div>
            {children}
            {action.isError && <ErrorNotice error={action.error} />}
            <div className="flex justify-end gap-2">
              <AlertDialog.Close render={<Button />}>Cancel</AlertDialog.Close>
              <Button
                type="submit"
                variant={button.variant === "danger" ? "danger" : "primary"}
                disabled={action.isPending}
              >
                {label}
              </Button>
            </div>
          </form>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
