import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { isThreadRunWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useAtomMount } from "@effect/atom-react";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  createThreadActiveAgentCountAtom,
  createShownThreadPages,
  startIdleThreadPageSaver,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import {
  createAppReturningAtom,
  createShownConnectionPhaseAtom,
  createSteadyShellAtoms,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "./pending-thread-creation";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentPresentations } from "./presentation";
import { threadOutboxManager } from "./thread-outbox";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.commandHistoryAtom,
);
export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
/** When the app was last opened: null in the background, 0 since its launch. `App.tsx` sets it. */
export const appOpenedAtAtom = Atom.make<number | null>(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-app-opened-at"),
);
export const appReturningAtom = createAppReturningAtom(appOpenedAtAtom);
export const shownConnectionPhaseAtom = createShownConnectionPhaseAtom({
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  appReturningAtom,
});
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: shownConnectionPhaseAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: threadFamilies.familyAtom,
  subagentsSourceAtom: environmentThreadDetails.subagentsSourceAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadTagsUnreadAtom: serverEnvironment.hiddenThreadTagsUnreadAtom,
  threadGroupsEnabledAtom: serverEnvironment.threadGroupsEnabledAtom,
});
/** Counts the app's returns from the background; `App.tsx` adds them. */
export const foregroundReturnsAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-foreground-returns"),
);
/**
 * `flag` is true from the first mount of `mount` until its last unmount. The registry drops an
 * unmounted atom one task later, so a view that hands over to another in one commit keeps it true.
 */
function mountedFlag(label: string) {
  const flag = Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(label));
  const mount = Atom.make((get) => {
    const { registry } = get;
    registry.set(flag, true);
    // `get` is closed before finalizers run, so it cannot clear the flag.
    get.addFinalizer(() => registry.set(flag, false));
    return null;
  }).pipe(Atom.withLabel(`${label}-mount`));
  return { flag, mount };
}
const threadListOnScreen = mountedFlag("mobile-thread-list-on-screen");
const liveThreadRowView = mountedFlag("mobile-live-thread-row-view");
const noViewAtom = Atom.make(null).pipe(Atom.keepAlive, Atom.withLabel("mobile-no-view"));
const steadyShells = createSteadyShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  rowActionsAtom: threadEnvironment.rowActionsAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  foregroundAtom: foregroundReturnsAtom,
  appOpenedAtAtom,
  onScreenAtom: Atom.make((get) => get(threadListOnScreen.flag) && !get(liveThreadRowView.flag)),
});
/**
 * True while lists show older rows than the client holds. After the app returns or an
 * environment reconnects, rows wait briefly so that environments that answer close together
 * change a list in one update. Requests and removals do not wait.
 */
export const steadyShellsHoldingAtom = steadyShells.holdingAtom;
/** Environments whose listed rows may be out of date, after a short delay; see client-runtime. */
export const staleThreadRowEnvironmentIdsAtom = steadyShells.staleRowEnvironmentIdsAtom;
/** The same, for hosts checking in rather than retrying: the header's syncing status. */
export const syncingThreadsEnvironmentIdsAtom = steadyShells.syncingEnvironmentIdsAtom;
/** A connected environment still syncs, but the list does not wait for it; see client-runtime. */
export const quietThreadSyncAtom = steadyShells.quietSyncAtom;
/** The environment's socket has not answered since the app came back. */
export const unconfirmedEnvironmentAtom = steadyShells.unconfirmedAtom;

/** Shows every environment's latest rows now, for an action that plans from the list. */
export function showLatestThreadRows() {
  appAtomRegistry.update(steadyShells.latestRequestsAtom, (count) => count + 1);
}

/**
 * Marks a thread list on screen. While none is, rows show as they come, so a list the user
 * returns to shows the latest rows.
 */
export function useThreadListOnScreen(visible: boolean) {
  useAtomMount(visible ? threadListOnScreen.mount : noViewAtom);
}

/**
 * For a view that plans from the server's rows (Arrange): while it is mounted, rows show as they
 * come, as with no list on screen. A replay still waits until its environment is live.
 */
export function useLiveThreadRows() {
  useAtomMount(liveThreadRowView.mount);
}
const steadyNavigationShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: shownConnectionPhaseAtom,
  snapshotAtom: steadyShells.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: threadFamilies.familyAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadTagsUnreadAtom: serverEnvironment.hiddenThreadTagsUnreadAtom,
  threadGroupsEnabledAtom: serverEnvironment.threadGroupsEnabledAtom,
});
export const steadyNavigationThreadShellsAtom = steadyNavigationShells.navigationThreadShellsAtom;
/** Search lists read the live rows, so a match that arrives while searching shows. */
export const searchThreadShellsAtom = environmentThreadShells.liveNavigationThreadShellsAtom;
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
export const threadActiveAgentCountAtom = createThreadActiveAgentCountAtom({
  subagentsSourceAtom: environmentThreadDetails.subagentsSourceAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  excludedSubagentIdsAtom: environmentThreadShells.excludedSubagentIdsAtom,
});

// Long enough for the opened screen to subscribe; its subscription keeps the thread after this.
const OPENING_THREAD_HOLD_MS = 3_000;

/**
 * Starts loading a thread being opened before its screen renders and subscribes, which
 * otherwise waits for navigation to commit.
 */
export function startOpeningEnvironmentThread(environmentId: EnvironmentId, threadId: ThreadId) {
  // A thread whose creation is still queued would load as not found and stay deleted;
  // the opened screen loads it once creation is delivered.
  const { detailRef } = selectThreadCreationDetail({
    threadRef: { environmentId, threadId },
    threadKey: scopedThreadKey(environmentId, threadId),
    queuedMessagesByThreadKey: appAtomRegistry.get(
      threadOutboxManager.queuedMessagesByThreadKeyAtom,
    ),
    outcomes: appAtomRegistry.get(pendingThreadCreationOutcomesAtom),
  });
  if (detailRef === null) return;
  const release = appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  setTimeout(release, OPENING_THREAD_HOLD_MS);
}

/** Saves each listed thread's latest page as it stops working, whatever screen shows. */
export const installIdleThreadPages = () =>
  startIdleThreadPageSaver({
    registry: appAtomRegistry,
    threadsAtom: environmentThreadShells.liveNavigationThreadShellsAtom,
    save: ({ environmentId, threadId }) =>
      void runAtomCommand(
        appAtomRegistry,
        threadEnvironment.saveLatestPage,
        { environmentId, input: { threadId } },
        { reportFailure: false },
      ),
  });

/** Saves the page of each thread the user scrolled to that has no saved copy. */
const shownThreadPages = createShownThreadPages(({ environmentId, threadId }) =>
  runAtomCommand(
    appAtomRegistry,
    threadEnvironment.saveMissingPage,
    { environmentId, input: { threadId } },
    { reportFailure: false },
  ),
);

let releaseShownThreads: ReadonlyArray<() => void> = [];

/**
 * Call when the user's scroll ends, with the threads in the viewport from top to bottom. The
 * middle one goes first. A working thread is left out: its page would be out of date.
 */
export function showThreadPages(threads: ReadonlyArray<EnvironmentThreadShell>) {
  for (const release of releaseShownThreads) release();
  const middle = (threads.length - 1) / 2;
  releaseShownThreads = threads
    .map((thread, index) => ({ thread, distance: Math.abs(index - middle) }))
    .filter(({ thread }) => !isThreadRunWorking(thread))
    .sort((left, right) => right.distance - left.distance)
    .map(({ thread }) =>
      shownThreadPages.show({ environmentId: thread.environmentId, threadId: thread.id }),
    );
}
