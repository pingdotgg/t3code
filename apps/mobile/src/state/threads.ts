import {
  createCaptainRequestAtoms,
  createRunningCaptainAtom,
} from "@t3tools/client-runtime/state/captain";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomMount } from "@effect/atom-react";
import {
  EnvironmentThreads,
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  createThreadActiveAgentCountAtom,
  createThreadHasSubagentsAtom,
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
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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
  {
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
    hiddenThreadTagsUnreadAtom: serverEnvironment.hiddenThreadTagsUnreadAtom,
  },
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
  threadRows: threadFamilies,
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
export const { captainRequestThreadsAtom, captainRequestsAtom, shownCaptainRequestAtom } =
  createCaptainRequestAtoms({
    captainThreadInputsAtom: environmentThreadShells.captainThreadInputsAtom,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
    quietThreadAtom: environmentThreadDetails.quietThreadAtom,
    assistantMessageTextAtom: environmentThreadDetails.assistantMessageTextAtom,
  });
export const runningCaptainAtom = createRunningCaptainAtom({
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
});
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
export const threadActiveAgentCountAtom = createThreadActiveAgentCountAtom({
  subagentsSourceAtom: environmentThreadDetails.subagentsSourceAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
});
export const threadHasSubagentsAtom = createThreadHasSubagentsAtom({
  subagentsSourceAtom: environmentThreadDetails.subagentsSourceAtom,
  descendantSubagentsAtom: environmentThreadShells.descendantSubagentsAtom,
  excludedSubagentIdsAtom: environmentThreadShells.excludedOpenSubagentIdsAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  firstSubagentAtom: threadFamilies.firstSubagentAtom,
  removedAtAtom: threadFamilies.removedAtAtom,
});

// Long enough for the opened screen to subscribe; its subscription keeps the thread after this.
const OPENING_THREAD_HOLD_MS = 3_000;

/** Keeps a thread loading until the returned function runs; undefined for one not created yet. */
function holdEnvironmentThread(environmentId: EnvironmentId, threadId: ThreadId) {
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
  if (detailRef === null) return undefined;
  return appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
}

/**
 * Starts loading a thread being opened before its screen renders and subscribes, which
 * otherwise waits for navigation to commit.
 */
export function startOpeningEnvironmentThread(environmentId: EnvironmentId, threadId: ThreadId) {
  const release = holdEnvironmentThread(environmentId, threadId);
  if (release !== undefined) setTimeout(release, OPENING_THREAD_HOLD_MS);
}

/**
 * `startOpeningEnvironmentThread` for the thread a launch opens, ahead of the other machines' work.
 * Its screen can take longer than the usual hold to mount, so the hold counts from `screenCanOpen`.
 */
export async function startOpeningLaunchThread(
  ref: ScopedThreadRef,
  screenCanOpen: Promise<void>,
): Promise<void> {
  // Queued creations are still on disk this early.
  await threadOutboxManager.load();
  EnvironmentThreads.syncThreadFirst(ref);
  const release = holdEnvironmentThread(ref.environmentId, ref.threadId);
  if (release === undefined) return;
  await screenCanOpen;
  await new Promise((resolve) => setTimeout(resolve, OPENING_THREAD_HOLD_MS));
  release();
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
