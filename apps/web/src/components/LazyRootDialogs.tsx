import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect } from "react";

import { useCaptainIconDialog } from "./captainIconDialogStore";
import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
// The full Lucide set loads with it.
const LazyCaptainIconDialog = lazy(() => import("./CaptainIconDialog"));
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

export function CaptainIconDialogHost() {
  const captain = useCaptainIconDialog((state) => state.captain);
  if (captain === null) return null;
  // A save that ends after another dialog opened must not close that one.
  const close = () =>
    useCaptainIconDialog.setState((state) =>
      state.captain === captain ? { captain: null } : state,
    );
  return (
    <DialogWindow onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyCaptainIconDialog
          key={`${captain.environmentId}:${captain.id}`}
          captain={captain}
          onClose={close}
        />
      </Suspense>
    </DialogWindow>
  );
}

/** Hosted once at the root, so Cmd-K and Settings can open it from anywhere. */
export function UseInAnotherAppDialogHost() {
  const request = useAtomValue(mcpAppDialogRequestAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyUseInAnotherAppDialog requested={request.environmentId} />
    </Suspense>
  );
}
