import { createSmartCleanupAtoms } from "@t3tools/client-runtime/state/smart-cleanup";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import type { EnvironmentId, OrchestrationV2ThreadShell } from "@t3tools/contracts";

import { environmentShell } from "./shell";
import { environmentThreadShells, threadFamilies } from "./threads";

const threadListStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" ? "live" : Option.isSome(shell.error) ? "failed" : "pending";
  }),
);

const NO_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = [];
// The list before the settles, snoozes and unpins this client shows ahead of the server's
// answer. The snapshot changes with every event; its thread array only when a thread does.
const confirmedThreadListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(threadFamilies.snapshotAtom(environmentId))?.threads ?? NO_THREADS),
);
const confirmedThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      new Map(get(confirmedThreadListAtom(environmentId)).map((thread) => [thread.id, thread])),
  ),
);
const threadListGenerationAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(environmentShell.stateValueAtom(environmentId)).generation),
);

export const smartCleanup = createSmartCleanupAtoms(connectionAtomRuntime, {
  environmentIdsAtom: environmentSummaries.environmentIdsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  liveThreadsAtom: confirmedThreadsAtom,
  threadListStatusAtom,
  threadListGenerationAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  tagFilterActiveAtom: environmentThreadShells.anyEnvironmentHidingAtom,
});

/** Some connected environment has Smart cleanup on in Labs, so its entry points show. */
export const smartCleanupAvailableAtom = Atom.make(
  (get) => get(smartCleanup.scannedEnvironmentIdsAtom).length > 0,
);
