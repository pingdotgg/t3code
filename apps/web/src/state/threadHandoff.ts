import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations, environmentSummaries } from "./presentation";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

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

/** A linked machine a thread menu offers by name. The dialog still checks it can take the thread. */
export interface HandoffTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

const namesQuery = (environmentId: EnvironmentId) =>
  peerLinkEnvironment.names({ environmentId, input: {} });

/**
 * The linked machines of each environment whose threads this client may move, by name, once
 * loaded. A thread menu opens without waiting, so the sidebar mounts this to keep them warm.
 * It reads link names, which probe nothing; `threadHandoffEnvironment.options` asks every
 * linked machine for a project, so only the dialog reads that.
 */
export const handoffTargetsAtom = Atom.make((get) => {
  const identities = get(environmentSummaries.identitiesAtom);
  const targets = new Map<EnvironmentId, ReadonlyArray<HandoffTarget>>();
  for (const environmentId of get(environmentPresentations.serverConfigsAtom).keys()) {
    if (!get(canMoveThreadsAtom(environmentId))) continue;
    const names = get(namesQuery(environmentId));
    if (!AsyncResult.isSuccess(names)) continue;
    const labels = linkedEnvironmentNames({ links: names.value.links, environments: identities });
    targets.set(
      environmentId,
      [...labels].map(([targetId, label]) => ({ environmentId: targetId, label })),
    );
  }
  return targets;
}).pipe(Atom.withLabel("thread-handoff:targets"));

const NAMES_STALE_MS = 10_000;

/**
 * The machines a thread menu on `environmentId` can name, or null before they load. Links made
 * elsewhere are not pushed, so an old answer is reread in the background for the next menu.
 */
export function readHandoffTargets(
  environmentId: EnvironmentId,
): ReadonlyArray<HandoffTarget> | null {
  const names = appAtomRegistry.get(namesQuery(environmentId));
  if (
    AsyncResult.isSuccess(names) &&
    !names.waiting &&
    Date.now() - names.timestamp > NAMES_STALE_MS
  ) {
    appAtomRegistry.refresh(namesQuery(environmentId));
  }
  return appAtomRegistry.get(handoffTargetsAtom).get(environmentId) ?? null;
}

/**
 * Which thread has the "Continue on another machine" dialog open, and the machine a menu picked
 * for it, if any. The thread menu and the command palette both close as their command runs, so
 * the root renders the dialog once.
 */
export const threadHandoffDialogAtom = Atom.make<{
  readonly threadRef: ScopedThreadRef;
  readonly target: HandoffTarget | null;
  /** When the dialog asked again. Answers settled before this may still offer an unlinked machine. */
  readonly askedAt: number;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("thread-handoff:dialog-thread"));

registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(threadHandoffDialogAtom);
  if (current !== null && scopedThreadKey(current.threadRef) !== threadKey) {
    appAtomRegistry.set(threadHandoffDialogAtom, null);
  }
});

/**
 * Opens the move dialog. With a `target`, it starts on that machine and never on another, and
 * asks again which machines can take the thread: a cached answer may still offer an unlinked one.
 */
export function openThreadHandoffDialog(
  threadRef: ScopedThreadRef,
  target: HandoffTarget | null = null,
): void {
  // Taken before the refresh: a fast answer can settle before the dialog renders.
  const askedAt = Date.now();
  if (target !== null) {
    appAtomRegistry.refresh(
      threadHandoffEnvironment.options({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
    );
  }
  appAtomRegistry.set(threadHandoffDialogAtom, { threadRef, target, askedAt });
}

/** Failed moves this client closed, hidden until the environment clears them. */
export const dismissedThreadHandoffsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:dismissed"),
);
