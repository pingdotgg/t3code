import { Dialog } from "@base-ui/react/dialog";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { ErrorNotice } from "./QueryState";
import { Button, type ButtonProps } from "./ui/button";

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
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 z-40 max-h-[calc(100dvh-2rem)] w-[min(32rem,calc(100vw-2rem))] -translate-1/2 overflow-y-auto rounded-lg border border-border bg-panel p-5 text-foreground shadow-xl outline-none">
          <form
            className="flex flex-col gap-4"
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
            <div className="flex flex-col gap-1.5">
              <Dialog.Title className="text-base font-semibold wrap-break-word">
                {title}
              </Dialog.Title>
              <Dialog.Description className="text-muted-foreground">
                {description}
              </Dialog.Description>
            </div>
            {children}
            {save.isError && <ErrorNotice error={save.error} />}
            <div className="flex justify-end gap-2">
              <Dialog.Close render={<Button />}>Cancel</Dialog.Close>
              <Button type="submit" variant="primary" disabled={save.isPending}>
                {submitLabel}
              </Button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
