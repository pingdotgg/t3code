import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import {
  readRelayClientInstallDialogState,
  subscribeRelayClientInstallDialog,
} from "../cloud/relayClientInstallDialog";
import { threadHandoffDialog } from "../state/threadHandoff";
import { closeThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "../state/threadWorkspace";
import {
  readWorktreeLayoutApprovalState,
  respondToWorktreeLayoutApproval,
  subscribeWorktreeLayoutApprovalHost,
} from "../worktreeLayoutApproval";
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
const LazyConnectOnboardingDialog = lazy(() =>
  import("./cloud/ConnectOnboardingDialog").then((module) => ({
    default: module.ConnectOnboardingDialog,
  })),
);
const LazyRelayClientInstallDialog = lazy(() =>
  import("./cloud/RelayClientInstallDialog").then((module) => ({
    default: module.RelayClientInstallDialog,
  })),
);
const LazyGuestShareDialog = lazy(() =>
  import("./chat/GuestShareControls").then((module) => ({
    default: module.GuestShareDialog,
  })),
);
const LazyThreadHandoffDialog = lazy(() =>
  import("./chat/ThreadHandoffDialog").then((module) => ({
    default: module.ThreadHandoffDialog,
  })),
);
const LazyThreadWorkspaceDialog = lazy(() =>
  import("./chat/ThreadWorkspaceDialog").then((module) => ({
    default: module.ThreadWorkspaceDialog,
  })),
);
const LazyWorktreeLayoutApprovalDialogContent = lazy(() =>
  import("./WorktreeLayoutApprovalDialogHost").then((module) => ({
    default: module.WorktreeLayoutApprovalDialogContent,
  })),
);
const LazyDevReplayHost = lazy(() =>
  import("./DevReplayHost").then((module) => ({ default: module.DevReplayHost })),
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

export function ConnectOnboardingDialogHost() {
  if (!hasCloudPublicConfig()) return null;
  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialog />
    </Suspense>
  );
}

export function RelayClientInstallDialogHost() {
  const state = useSyncExternalStore(
    subscribeRelayClientInstallDialog,
    readRelayClientInstallDialogState,
    readRelayClientInstallDialogState,
  );
  const [hasOpened, setHasOpened] = useState(state.status !== "idle");
  if (state.status !== "idle" && !hasOpened) setHasOpened(true);
  if (!hasOpened) return null;
  return (
    <Suspense fallback={null}>
      <LazyRelayClientInstallDialog />
    </Suspense>
  );
}

export function GuestShareDialogHost() {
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

export function ThreadHandoffDialogHost() {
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

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  return (
    // The key is on the window wrapper: a request that replaces another opens in its own window.
    <DialogWindow key={request.id} onWindowClosed={() => closeThreadWorkspaceDialog(request)}>
      <Suspense fallback={null}>
        <LazyThreadWorkspaceDialog request={request} />
      </Suspense>
    </DialogWindow>
  );
}

export function WorktreeLayoutApprovalDialogHost() {
  const { request, open } = useSyncExternalStore(
    subscribeWorktreeLayoutApprovalHost,
    readWorktreeLayoutApprovalState,
    readWorktreeLayoutApprovalState,
  );
  const [hasOpened, setHasOpened] = useState(open || request !== null);
  if ((open || request !== null) && !hasOpened) setHasOpened(true);
  if (!hasOpened) return null;
  const decline = () => {
    if (request !== null) respondToWorktreeLayoutApproval(request.id, false);
  };
  return (
    <DialogWindow open={open} onWindowClosed={decline}>
      <Suspense fallback={null}>
        <LazyWorktreeLayoutApprovalDialogContent />
      </Suspense>
    </DialogWindow>
  );
}

export function DevReplayDialogHost() {
  return (
    <Suspense fallback={null}>
      <LazyDevReplayHost />
    </Suspense>
  );
}
