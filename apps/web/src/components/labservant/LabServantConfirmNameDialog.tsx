import { T, useGT, Var } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { labservantNameConfirmed } from "./labservantPage.logic";

/** Submits on Enter, but not while an input method is composing. */
export const onLabServantEnter =
  (submit: () => void) => (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

/**
 * T3's AlertDialog for a destructive LabServant action: the button enables once the exact name is
 * typed. Mounted only while open, so a reopened dialog starts empty.
 */
export function LabServantConfirmNameDialog(props: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly details?: ReactNode;
  readonly confirmName: string;
  readonly confirmLabel: ReactNode;
  readonly children?: ReactNode;
  readonly ready?: boolean;
  readonly onCancel: () => void;
  /** Called with the exact name, as the server's confirmation expects it. */
  readonly onConfirm: (confirm: string) => void;
}) {
  const gt = useGT();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const matches = labservantNameConfirmed(typed, props.confirmName) && props.ready !== false;
  const confirm = () => {
    if (matches) props.onConfirm(props.confirmName);
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-3 px-6 pb-4">
          {props.details}
          {props.children}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={inputId}>
              <T>
                Type <Var>{<span className="font-mono">{props.confirmName}</span>}</Var> to confirm
              </T>
            </Label>
            <Input
              id={inputId}
              font="mono"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              aria-label={gt("Environment name")}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={onLabServantEnter(confirm)}
            />
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={!matches} onClick={confirm}>
            {props.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
