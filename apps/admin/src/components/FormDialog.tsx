import { Dialog } from "@base-ui/react/dialog";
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

/** A button that opens a form. It closes once saved; a refusal stays beside what was typed. */
export function FormDialog<Result>({
  label,
  icon,
  accessibleLabel,
  title,
  description,
  submitLabel = label,
  onSubmit,
  onSaved,
  children,
  ...button
}: {
  readonly label: string;
  readonly icon?: ReactNode;
  /** Names the row it acts on, for readers who hear the button alone. */
  readonly accessibleLabel?: string;
  readonly title: string;
  readonly description: ReactNode;
  readonly submitLabel?: string;
  readonly onSubmit: (fields: FormData) => Promise<Result>;
  readonly onSaved?: (result: Result) => void;
  /** Uncontrolled fields: they mount with the dialog, so each opening starts over. */
  readonly children: ReactNode;
} & Pick<ButtonProps, "variant" | "size" | "disabled">) {
  const [open, setOpen] = useState(false);
  const save = useMutation({ mutationFn: onSubmit });
  return (
    <Dialog.Root
      open={open}
      // A stray click must not throw away a long form.
      disablePointerDismissal
      onOpenChange={(next) => {
        if (next) save.reset();
        setOpen(next);
      }}
    >
      <Dialog.Trigger render={<Button aria-label={accessibleLabel} {...button} />}>
        {icon}
        {label}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Viewport className={DIALOG_VIEWPORT}>
          <Dialog.Popup className={DIALOG_POPUP}>
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                save.mutate(new FormData(event.currentTarget), {
                  onSuccess: (result) => {
                    setOpen(false);
                    onSaved?.(result);
                  },
                });
              }}
            >
              <div className={DIALOG_HEADER}>
                <Dialog.Title className={DIALOG_TITLE}>{title}</Dialog.Title>
                <Dialog.Description className={DIALOG_DESCRIPTION}>
                  {description}
                </Dialog.Description>
              </div>
              <div className={DIALOG_PANEL}>
                {children}
                {save.isError && <ErrorNotice error={save.error} />}
              </div>
              <div className={DIALOG_FOOTER}>
                <Dialog.Close render={<Button />}>Cancel</Dialog.Close>
                <Button type="submit" variant="primary" disabled={save.isPending}>
                  {submitLabel}
                </Button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
