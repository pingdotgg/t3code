// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { T, useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import {
  completeVoiceCancelConfirmationClose,
  readVoiceCancelConfirmation,
  resolveVoiceCancelConfirmation,
  subscribeVoiceCancelConfirmation,
} from "../../speech/voiceCancelConfirmation";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { DialogWindow } from "../DialogWindow";
import { usePortalContainer } from "../ui/portal-container";
import { Button } from "../ui/button";

function formatElapsed(ms: number) {
  const seconds = Math.floor(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Asks before a long recording is cancelled. Discard takes the initial focus, so Enter throws the
 * recording away and Escape (closing the dialog) keeps it going.
 */
export function VoiceCancelConfirmDialogHost() {
  const state = useSyncExternalStore(
    subscribeVoiceCancelConfirmation,
    readVoiceCancelConfirmation,
    readVoiceCancelConfirmation,
  );

  return (
    <DialogWindow
      open={state.open}
      onWindowClosed={() => {
        resolveVoiceCancelConfirmation(false);
        completeVoiceCancelConfirmationClose();
      }}
    >
      <VoiceCancelDialog {...state} />
    </DialogWindow>
  );
}

function VoiceCancelDialog(state: ReturnType<typeof readVoiceCancelConfirmation>) {
  const gt = useGT();
  const container = usePortalContainer();
  // Recordings often run inside popovers (z-130), which would otherwise cover the dialog.
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);

  return (
    <>
      <div ref={setLayer} className="relative z-140" />
      <AlertDialog
        open={state.open}
        onOpenChange={(open) => {
          if (!open) resolveVoiceCancelConfirmation(false);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) completeVoiceCancelConfirmationClose();
        }}
      >
        <AlertDialogPopup portalContainer={container ?? layer}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Discard this recording?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {gt`You've been recording for ${{ elapsed: formatElapsed(state.elapsedMs) }}. What you've said so far won't be transcribed.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Keep recording</T>
            </AlertDialogClose>
            <AlertDialogAction onClick={() => resolveVoiceCancelConfirmation(true)}>
              <T>Discard</T>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
