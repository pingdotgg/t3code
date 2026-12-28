import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerThreadOverlay } from "../chat/threadOverlayRetention";

/** Which thread has the Team Relay share dialog open; rendered once at the root. */
export const teamRelayShareDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("team-relay:share-dialog-thread"),
);

registerThreadOverlay((shown) => {
  const current = appAtomRegistry.get(teamRelayShareDialogThreadAtom);
  if (current !== null && !shown(scopedThreadKey(current))) {
    appAtomRegistry.set(teamRelayShareDialogThreadAtom, null);
  }
});

export function openTeamRelayShareDialog(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(teamRelayShareDialogThreadAtom, threadRef);
}
