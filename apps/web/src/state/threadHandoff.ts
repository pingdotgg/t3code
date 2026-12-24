import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  createHandoffTargetsAtom,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentThreadShells } from "./threads";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.quietThreadShellAtom,
);

/** Whether `environmentId` offers links and this client may move its threads over one. */
export const canMoveThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      offersLinkedEnvironments(
        get(environmentPresentations.serverConfigsAtom).get(environmentId),
      ) && get(threadHandoffEnvironment.start.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`thread-handoff:available:${environmentId}`)),
);

export function readCanMoveThreads(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canMoveThreadsAtom(environmentId));
}

const namesQuery = (environmentId: EnvironmentId) =>
  peerLinkEnvironment.names({ environmentId, input: {} });

/** The machines thread menus name. A menu opens without waiting, so the sidebar mounts this. */
export const handoffTargetsAtom = createHandoffTargetsAtom({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  identitiesAtom: environmentSummaries.identitiesAtom,
  namesAtom: namesQuery,
  permissionAtom: threadHandoffEnvironment.start.permissionAtom,
});

/** Links made elsewhere are not pushed, so each menu rereads them for the next one. */
export function readHandoffTargets(environmentId: EnvironmentId) {
  const targets = appAtomRegistry.get(handoffTargetsAtom).get(environmentId);
  appAtomRegistry.refresh(namesQuery(environmentId));
  return targets;
}

export const threadHandoffDialog = createThreadDialog("thread-handoff:dialog-thread");
export const openThreadHandoffDialog = threadHandoffDialog.open;

/** Failed moves this client closed, hidden until the environment clears them. */
export const dismissedThreadHandoffsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:dismissed"),
);
