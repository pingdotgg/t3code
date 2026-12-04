import { createSmartCleanupAtoms } from "@t3tools/client-runtime/state/smart-cleanup";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentThreadShells, threadEnvironment } from "./threads";

const liveThreadsLoadedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(threadEnvironment.snapshotAtom(environmentId)) !== null),
);

export const smartCleanup = createSmartCleanupAtoms(connectionAtomRuntime, {
  environmentIdsAtom: environmentSummaries.environmentIdsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  liveThreadsAtom: environmentThreadShells.environmentThreadIndexAtom,
  liveThreadsLoadedAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  tagFilterActiveAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  remoteWorkKeysAtom: environmentThreadShells.remoteWorkAtom,
});

/** Some connected environment has Smart cleanup on in Labs, so its entry points show. */
export const smartCleanupAvailableAtom = Atom.make(
  (get) => get(smartCleanup.scannedEnvironmentIdsAtom).length > 0,
);
