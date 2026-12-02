import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerThreadOverlay } from "./threadOverlayRetention";

/**
 * Which thread has the guest share dialog open. The thread menu and the command palette both
 * close as their command runs, so the chat view renders the dialog once.
 */
export const guestShareDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("guest-share:dialog-thread"),
);

registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(guestShareDialogThreadAtom);
  if (current !== null && scopedThreadKey(current) !== threadKey) {
    appAtomRegistry.set(guestShareDialogThreadAtom, null);
  }
});

export function openGuestShareDialog(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(guestShareDialogThreadAtom, threadRef);
}
