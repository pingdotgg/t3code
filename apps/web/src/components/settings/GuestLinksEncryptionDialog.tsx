import { T } from "gt-react";
import {
  END_TO_END_ENCRYPTION_DOCS_URL,
  type GuestLinksEncryptionSwitch,
} from "@t3tools/client-runtime/guest-links-encryption";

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

/** Asks which switch gives way; see `guestLinksEncryptionConflict`. */
export function GuestLinksEncryptionDialog({
  turningOn,
  canTurnOffOther = true,
  onClose,
  onChoose,
}: {
  readonly turningOn: GuestLinksEncryptionSwitch | null;
  /** False when this session or a policy keeps the other switch from changing. */
  readonly canTurnOffOther?: boolean;
  readonly onClose: () => void;
  /** Turns the switch on, and leaves the other one on or turns it off. */
  readonly onChoose: (choice: "keep-both" | "turn-off-other") => void;
}) {
  return (
    <AlertDialog
      open={turningOn !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {turningOn ? (
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Guest links aren't end-to-end encrypted</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Guests open their link in a browser, which can't use end-to-end encryption. Their
                connection is encrypted like any website, and T3 Connect relays it as regular web
                traffic. Everything else from other networks stays end-to-end encrypted.{" "}
                <a
                  href={END_TO_END_ENCRYPTION_DOCS_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2"
                >
                  How encryption works
                </a>
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            {canTurnOffOther ? (
              <Button variant="outline" onClick={() => onChoose("turn-off-other")}>
                {turningOn === "require-encryption" ? (
                  <T>Turn off guest links</T>
                ) : (
                  <T>Turn off Require encryption</T>
                )}
              </Button>
            ) : null}
            <Button onClick={() => onChoose("keep-both")}>
              <T>Keep both on</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      ) : null}
    </AlertDialog>
  );
}
