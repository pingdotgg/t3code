import { KIN_FORM_DISCARD } from "@t3tools/client-runtime/kin/kinWorkForms";
import { useBlocker } from "@tanstack/react-router";
import { useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { useAppRouteModalCloseGuard } from "../components/AppRouteModal";
import { Button } from "../components/ui/button";

/**
 * Closing a form that holds unsaved typing asks "Discard what you typed?" first; an untouched
 * form closes at once. Route Cancel, Escape and a click outside through `close`, and render `ask`
 * inside the form's dialog.
 */
export function useKinFormDiscard(typed: boolean, onClose: () => void) {
  const [asking, setAsking] = useState(false);
  const close = () => {
    if (typed) setAsking(true);
    else onClose();
  };
  const ask = (
    <AlertDialog open={asking} onOpenChange={setAsking}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{KIN_FORM_DISCARD.title}</AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            {KIN_FORM_DISCARD.keep}
          </AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              setAsking(false);
              onClose();
            }}
          >
            {KIN_FORM_DISCARD.discard}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return { close, ask };
}

/**
 * A page that holds unsaved typing asks "Discard what you typed?" (Keep editing / Discard) before
 * any way out: another route or Settings page, browser Back, reload or tab close, and closing the
 * modal it sits in (Esc, the close button, a backdrop press). Render `ask` in the page.
 */
export function useKinLeaveGuard(typed: boolean) {
  // Set once the person chose Discard, so the route's blocker lets the same leave through.
  const released = useRef(false);
  const [closing, setClosing] = useState<((leave: boolean) => void) | null>(null);
  const blocker = useBlocker({
    shouldBlockFn: () => typed && !released.current,
    enableBeforeUnload: () => typed && !released.current,
    withResolver: true,
  });
  const [askBeforeClose] = useState(
    () => () => new Promise<boolean>((resolve) => setClosing(() => resolve)),
  );
  useAppRouteModalCloseGuard(typed ? askBeforeClose : null);
  const answer = (leave: boolean) => {
    if (leave) released.current = true;
    closing?.(leave);
    setClosing(null);
    if (leave) blocker.proceed?.();
    else blocker.reset?.();
  };
  const ask = (
    <AlertDialog
      open={closing !== null || blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open) answer(false);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{KIN_FORM_DISCARD.title}</AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            {KIN_FORM_DISCARD.keep}
          </AlertDialogClose>
          <Button variant="destructive" onClick={() => answer(true)}>
            {KIN_FORM_DISCARD.discard}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return ask;
}
