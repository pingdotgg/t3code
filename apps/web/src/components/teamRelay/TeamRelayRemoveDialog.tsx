import type { TeamRelayChatMessage } from "@t3tools/contracts/teamRelayChat";
import { T } from "gt-react";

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

export function TeamRelayRemoveDialog({
  message,
  onClose,
  onRemove,
}: {
  /** The message to ask about; closed while null. */
  readonly message: TeamRelayChatMessage | null;
  readonly onClose: () => void;
  readonly onRemove: (eventId: string) => void;
}) {
  return (
    <AlertDialog open={message !== null} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Remove this message?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              It disappears for everyone else. Messages are kept forever, so your org keeps the
              original for its records.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              onClose();
              if (message) onRemove(message.id);
            }}
          >
            <T context="verb, remove a message from view">Remove</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
