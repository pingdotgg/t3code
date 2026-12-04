import { createSmartCleanupAtoms } from "@t3tools/client-runtime/state/smart-cleanup";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

const threadListStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" ? "live" : Option.isSome(shell.error) ? "failed" : "pending";
  }),
);

export const smartCleanup = createSmartCleanupAtoms(connectionAtomRuntime, {
  environmentIdsAtom: environmentSummaries.environmentIdsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  liveThreadsAtom: environmentThreadShells.environmentThreadIndexAtom,
  threadListStatusAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  tagFilterActiveAtom: environmentThreadShells.anyEnvironmentHidingAtom,
});

/** Some connected environment has Smart cleanup on in Labs, so its entry points show. */
export const smartCleanupAvailableAtom = Atom.make(
  (get) => get(smartCleanup.scannedEnvironmentIdsAtom).length > 0,
);
