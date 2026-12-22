import { T } from "gt-react";
import { useState } from "react";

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
import { Checkbox } from "../ui/checkbox";

export function ThreadCloseDialog({
  onCancel,
  onConfirm,
}: {
  readonly onCancel: () => void;
  readonly onConfirm: (skipConfirmation: boolean) => void;
}) {
  const [skipConfirmation, setSkipConfirmation] = useState(false);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Close this thread?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>Your conversation and drafts are saved. Any running tasks will continue.</T>
          </AlertDialogDescription>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={skipConfirmation} onCheckedChange={setSkipConfirmation} />
            <T>Don't show this again</T>
          </label>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button onClick={() => onConfirm(skipConfirmation)}>
            <T>Close thread</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
