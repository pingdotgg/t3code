import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect } from "react";

import { threadHandoffDialog } from "../state/threadHandoff";
import { closeThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "../state/threadWorkspace";
import { guestShareDialog } from "./chat/guestShareDialogState";
import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);
const LazyGuestShareDialog = lazy(() =>
  import("./chat/GuestShareControls").then((module) => ({ default: module.GuestShareDialog })),
);
const LazyThreadHandoffDialog = lazy(() =>
  import("./chat/ThreadHandoffDialog").then((module) => ({
    default: module.ThreadHandoffDialog,
  })),
);
const LazyThreadWorkspaceDialogContent = lazy(() =>
  import("./chat/ThreadWorkspaceDialog").then((module) => ({
    default: module.ThreadWorkspaceDialogContent,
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

export function LazyGuestShareHost() {
  const request = useAtomValue(guestShareDialog.atom);
  if (request === null) return null;
  const close = () => guestShareDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyGuestShareDialog threadRef={request.threadRef} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}

export function LazyThreadHandoffHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyThreadHandoffDialog threadRef={request.threadRef} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}

export function LazyThreadWorkspaceHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  const close = () => closeThreadWorkspaceDialog(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyThreadWorkspaceDialogContent request={request} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}
