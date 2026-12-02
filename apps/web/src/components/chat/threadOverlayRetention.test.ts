import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openThreadHandoffDialog, threadHandoffDialogThreadAtom } from "~/state/threadHandoff";
import { openThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "~/state/threadWorkspace";
import { guestShareDialogThreadAtom, openGuestShareDialog } from "./guestShareDialogState";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";

it("closes the guest share and handoff dialogs when the route leaves their thread", () => {
  appAtomRegistry.reset();
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };
  openGuestShareDialog(threadA);
  openThreadHandoffDialog(threadA);

  retainThreadOverlaysForThread(scopedThreadKey(threadA));
  expect(appAtomRegistry.get(guestShareDialogThreadAtom)).toEqual(threadA);
  expect(appAtomRegistry.get(threadHandoffDialogThreadAtom)).toEqual(threadA);

  retainThreadOverlaysForThread(scopedThreadKey(threadB));
  expect(appAtomRegistry.get(guestShareDialogThreadAtom)).toBeNull();
  expect(appAtomRegistry.get(threadHandoffDialogThreadAtom)).toBeNull();
  appAtomRegistry.reset();
});

it("closes the workspace dialog when the route leaves its thread", () => {
  appAtomRegistry.reset();
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };

  try {
    openThreadWorkspaceDialog(threadA, "project");
    retainThreadOverlaysForThread(scopedThreadKey(threadA));
    expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toEqual({
      thread: threadA,
      mode: "project",
    });

    retainThreadOverlaysForThread(scopedThreadKey(threadB));
    expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
  } finally {
    appAtomRegistry.reset();
  }
});
