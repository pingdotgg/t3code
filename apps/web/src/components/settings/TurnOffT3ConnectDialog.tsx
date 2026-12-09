import { deregisterConfirmationText } from "@t3tools/client-runtime/relay";
import { T, useMessages, Var } from "gt-react";
import { useState } from "react";

import type { CloudAccountRemoval } from "~/cloud/useCloudLinkController";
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

/** Asks before the host's last T3 Connect option goes off and removes it from the account. */
export function TurnOffT3ConnectDialog({
  removal,
  onAnswer,
}: {
  readonly removal: CloudAccountRemoval | null;
  readonly onAnswer: (confirmed: boolean) => void;
}) {
  const m = useMessages();
  // Keeps the text while the dialog animates closed.
  const [shown, setShown] = useState(removal);
  if (removal !== null && removal !== shown) setShown(removal);

  return (
    <AlertDialog
      open={removal !== null}
      onOpenChange={(open) => {
        if (!open) onAnswer(false);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Remove <Var>{shown?.environment.label}</Var> from your T3 Connect account?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              This turns off T3 Connect here and removes the server from your account on all your
              devices.
            </T>
          </AlertDialogDescription>
          {shown ? (
            <AlertDialogDescription>
              {m(deregisterConfirmationText(shown.environment))}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" onClick={() => onAnswer(true)}>
            <T>Turn off and remove</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
