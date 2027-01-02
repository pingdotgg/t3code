import {
  type ActiveTurnComposerAction,
  composerThreadRunning,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createEnvironmentProjectAtoms } from "@t3tools/client-runtime/state/projects";
import {
  createAppReturningAtom,
  createShownConnectionPhaseAtom,
  createSteadyShellAtoms,
  type EnvironmentProject,
} from "@t3tools/client-runtime/state/shell";
import {
  createCaptainRequestAtoms,
  createRunningCaptainAtom,
} from "@t3tools/client-runtime/state/captain";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import {
  resolveActiveThreadRun,
  threadCanSteer,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  createThreadActiveAgentCountAtom,
  startIdleThreadPageSaver,
  threadHasCaughtUpTo,
  createOlderSettledThreadAtoms,
  createProjectHasThreadsAtom,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
  resolveListedAncestorThreadRef,
  unloadedOlderSettledCount,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isNativeMaintenanceCommand } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { draftModelPickMatchesThread, modelSelectionsEqual } from "@t3tools/shared/model";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { createForegroundReturnTracker } from "../connection/appStateWakeups.ts";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentCatalog, environmentPresentations, environmentShell } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";

export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
  {
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  },
);

/** Threads of these projects the shell left out (older settled threads), for a removal confirm. */
export function readUnloadedThreadCount(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): number {
  return unloadedOlderSettledCount({
    olderSettled: (environmentId) =>
      appAtomRegistry.get(olderSettledThreads.withAllDelegatedAtom(environmentId)),
    scopes: [...new Set(members.map((member) => member.environmentId))].map((environmentId) => ({
      environmentId,
      projectIds: members.flatMap((member) =>
        member.environmentId === environmentId ? [member.id] : [],
      ),
    })),
    threads: threads.filter((thread) =>
      members.some(
        (member) => member.environmentId === thread.environmentId && member.id === thread.projectId,
      ),
    ),
  });
}

/**
 * New threads still in the outbox, by scoped key. The server has not created them, and a thread
 * subscription retries "not found" every 250 ms, so their detail waits until delivery.
 */
const NO_UNDELIVERED_THREADS: ReadonlySet<string> = new Set<string>();
export const undeliveredThreadKeysAtom = Atom.make(NO_UNDELIVERED_THREADS).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:undelivered-thread-keys"),
);

type ThreadStateResult = Atom.Type<ReturnType<typeof environmentThreads.stateAtom>>;
const UNDELIVERED_THREAD_STATE: ThreadStateResult = AsyncResult.initial(true);
const deliveredThreadStateAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key)!;
  return Atom.make((get): ThreadStateResult =>
    get(undeliveredThreadKeysAtom).has(key)
      ? UNDELIVERED_THREAD_STATE
      : get(environmentThreads.stateAtom(ref.environmentId, ref.threadId)),
  );
});

/** `environmentThreads.stateAtom`, held back while the outbox has not delivered the thread. */
export const threadStateAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  deliveredThreadStateAtom(scopedThreadKey({ environmentId, threadId }));

export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(threadStateAtom);

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.commandHistoryAtom,
);

/** When the app was last opened: null in the background, 0 since its launch. */
const appOpenedAtAtom = Atom.make((get) => {
  let openedAt = currentAppState() === "background" ? null : 0;
  get.addFinalizer(
    onAppStateChange((state) => {
      openedAt = state === "background" ? null : (openedAt ?? Date.now());
      get.setSelf(openedAt);
    }),
  );
  return openedAt;
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:app-opened-at"));
export const appReturningAtom = createAppReturningAtom(appOpenedAtAtom);

export const shownConnectionPhaseAtom = createShownConnectionPhaseAtom({
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  appReturningAtom,
});

/** Threads across every connected environment, with run and request state for list rows. */
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: shownConnectionPhaseAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: threadFamilies.familyAtom,
  subagentsSourceAtom: environmentThreadDetails.subagentsSourceAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  threadGroupsEnabledAtom: serverEnvironment.threadGroupsEnabledAtom,
});
export const projectHasThreadsAtom = createProjectHasThreadsAtom({
  threadRefsByProject: environmentThreadShells.environmentThreadRefsByProjectAtom,
  olderSettled: olderSettledThreads.withAllDelegatedAtom,
});

// Kept outside the atom, so a rebuild of it does not look like a return to the steady rows.
let foregroundReturns = 0;
const foregroundReturnsAtom = Atom.make((get) => {
  const returned = createForegroundReturnTracker(currentAppState());
  get.addFinalizer(
    onAppStateChange((state) => {
      if (!returned(state)) return;
      foregroundReturns += 1;
      get.setSelf(foregroundReturns);
    }),
  );
  return foregroundReturns;
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:foreground-returns"));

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
const threadListOnScreen = mountedFlag("nitro:thread-list-on-screen");
const liveThreadRowView = mountedFlag("nitro:live-thread-row-view");
const noViewAtom = Atom.make(null).pipe(Atom.keepAlive, Atom.withLabel("nitro:no-view"));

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
/** The environments `steadyShellsHoldingAtom` holds rows for. */
export const steadyShellsHoldingEnvironmentIdsAtom = steadyShells.holdingEnvironmentIdsAtom;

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

const NULL_ROW_KEY_ATOM = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:sidebar-row-thread-key:none"),
);

// Atom family keeps phone portrait unsubscribed and skips re-renders on unrelated shell updates.
const sidebarRowThreadKeyAtom = Atom.family((openThreadKey: string) =>
  Atom.make((get): string | null => {
    const openThreadRef = parseScopedThreadKey(openThreadKey);
    if (openThreadRef === null) return openThreadKey;
    const rowRef = resolveListedAncestorThreadRef(
      openThreadRef,
      get(environmentThreadShells.quietThreadShellsAtom),
    );
    return scopedThreadKey(rowRef);
  }),
);

/** An open subagent, side chat or delegated task has no row; its listed ancestor's row is selected. */
export function useSidebarRowThreadKey(openThreadKey: string | null): string | null {
  return useAtomValue(
    openThreadKey === null ? NULL_ROW_KEY_ATOM : sidebarRowThreadKeyAtom(openThreadKey),
  );
}

/** The threads that lists arrange; see `steadyShellsHoldingAtom`. Search reads the live rows. */
export const steadyNavigationThreadShellsAtom = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: shownConnectionPhaseAtom,
  snapshotAtom: steadyShells.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: threadFamilies.familyAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  threadGroupsEnabledAtom: serverEnvironment.threadGroupsEnabledAtom,
}).navigationThreadShellsAtom;

export const environmentProjects = createEnvironmentProjectAtoms({
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
});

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
  excludedSubagentIdsAtom: environmentThreadShells.excludedSubagentIdsAtom,
});

const NO_PROJECT = Atom.make<EnvironmentProject | null>(null);

/** A project's atom, or a null one while its id is unknown (an empty id fails validation). */
export function projectAtomOrNone(
  environmentId: EnvironmentId,
  projectId: ProjectId | null | undefined,
) {
  return projectId == null
    ? NO_PROJECT
    : environmentProjects.projectAtom({ environmentId, projectId });
}

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** The composer's pending picks for a thread, as apps/mobile keeps them in its draft settings. */
export type ComposerSettings = {
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
};

const composerSettingsFamily = Atom.family((_key: string) =>
  Atom.make<ComposerSettings>({}).pipe(Atom.keepAlive),
);

export const composerSettingsAtom = (ref: ThreadRef) =>
  composerSettingsFamily(`${ref.environmentId}:${ref.threadId}`);

function updateComposerSettings(
  ref: ThreadRef,
  patch: (current: ComposerSettings) => ComposerSettings,
) {
  const atom = composerSettingsAtom(ref);
  appAtomRegistry.set(atom, patch(appAtomRegistry.get(atom)));
}

/** Stores a composer pick without applying it to the live thread. */
export function setComposerModelSelection(ref: ThreadRef, modelSelection: ModelSelection) {
  updateComposerSettings(ref, (current) => ({ ...current, modelSelection: { ...modelSelection } }));
}

/**
 * Sets the thread's model, as apps/mobile's selectThreadModel does: a pick on the thread's own
 * provider instance is saved on the thread at once; one on another instance replaces the live
 * session, so it waits in the composer for the next message.
 */
export function selectThreadModel(ref: ThreadRef, modelSelection: ModelSelection) {
  const pick = { ...modelSelection };
  updateComposerSettings(ref, (current) => ({ ...current, modelSelection: pick }));
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (thread?.modelSelection.instanceId !== pick.instanceId) return;
  void runAtomCommand(appAtomRegistry, threadEnvironment.setModelSelection, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, modelSelection: pick },
  }).then((result) => {
    // Released on the reply, so a later pick from another client shows.
    if (result._tag !== "Success") return;
    updateComposerSettings(ref, ({ modelSelection: current, ...rest }) =>
      current === pick ? rest : { ...rest, ...(current ? { modelSelection: current } : {}) },
    );
  });
}

/** Drops the composer's model pick once the thread saved it, so other clients' later changes show. */
export function releaseSavedModelPick(ref: ThreadRef, saved: ModelSelection) {
  updateComposerSettings(ref, ({ modelSelection: current, ...rest }) =>
    current === undefined || modelSelectionsEqual(current, saved)
      ? rest
      : { ...rest, modelSelection: current },
  );
}

// A successful answer may have steered a running turn instead of consuming the pick.
// Wait for its commit in the live shell, even if the user has left the thread.
export function reconcileAnswerModel(ref: ThreadRef, pick: ModelSelection, sequence: number) {
  const outcome = Atom.make((get) => {
    if (get(composerSettingsAtom(ref)).modelSelection !== pick) return "superseded";
    const shell = get(environmentShell.stateValueAtom(ref.environmentId));
    const snapshot = Option.getOrNull(shell.snapshot);
    if (
      shell.status !== "live" ||
      !snapshot ||
      snapshot.snapshotSequence < sequence ||
      get(threadEnvironment.pendingThreadIdsAtom(ref.environmentId)).has(ref.threadId)
    )
      return "pending";
    const saved = snapshot.threads.find((thread) => thread.id === ref.threadId)?.modelSelection;
    return saved && draftModelPickMatchesThread(pick, saved) ? "saved" : "unused";
  });
  const reconcile = () => {
    const state = appAtomRegistry.get(outcome);
    if (state === "pending") return;
    unsubscribe();
    if (state === "saved") releaseSavedModelPick(ref, pick);
  };
  const unsubscribe = appAtomRegistry.subscribe(outcome, reconcile);
  reconcile();
}

/** The permissions the next message runs with; the server records them on the turn. */
export function setComposerRuntimeMode(ref: ThreadRef, runtimeMode: RuntimeMode) {
  updateComposerSettings(ref, (current) => ({ ...current, runtimeMode }));
}

type PendingSend = {
  readonly messageId: MessageId;
  readonly maintenance: boolean;
  readonly sequence?: number;
};

// Match the thread snapshot's warm return window without holding its live subscription open.
const pendingSendsAtom = Atom.family((_key: string) =>
  Atom.make<ReadonlyArray<PendingSend>>([]).pipe(Atom.setIdleTTL("5 minutes")),
);

/** Tracks a turn send until the thread's projection catches up to it. */
export function trackPendingSend(ref: ThreadRef, send: PendingSend) {
  const sends = pendingSendsAtom(scopedThreadKey(ref));
  appAtomRegistry.update(sends, (sent) => [
    ...sent.filter((entry) => entry.messageId !== send.messageId),
    send,
  ]);
}

/** Records a send's commit sequence on success, or drops it when the send fails or stops. */
export function settlePendingSend(ref: ThreadRef, messageId: MessageId, sequence?: number) {
  const sends = pendingSendsAtom(scopedThreadKey(ref));
  if (!appAtomRegistry.getNodes().has(sends)) return;
  appAtomRegistry.update(sends, (sent) =>
    sequence === undefined
      ? sent.filter((entry) => entry.messageId !== messageId)
      : sent.map((entry) => (entry.messageId === messageId ? { ...entry, sequence } : entry)),
  );
}

// Retire an echo permanently, even when a later bounded snapshot omits the message.
export const unechoedSendsAtom = Atom.family((key: string) => {
  const sends = pendingSendsAtom(key);
  const state = environmentThreadDetails.stateAtom(parseScopedThreadKey(key)!);
  return Atom.make((get) => {
    const pending = get(sends);
    if (pending.length === 0) return pending;
    get.subscribe(
      state,
      (thread) => {
        const sent = get.once(sends);
        const snapshot = {
          sequence: thread.sequence,
          messages: Option.getOrUndefined(thread.data)?.messages,
        };
        const remaining = sent.filter((entry) => !threadHasCaughtUpTo(entry, snapshot));
        if (remaining.length !== sent.length) get.set(sends, remaining);
      },
      { immediate: true },
    );
    return get.once(sends);
  }).pipe(Atom.withLabel(`nitro:unechoed-sends:${key}`));
});

export function pendingSentTurn(sent: ReadonlyArray<PendingSend>, projection: ThreadStructure) {
  return composerThreadRunning(projection.runs, null) ? undefined : sent[0];
}

export function canSteerTurn(
  projection: ThreadStructure,
  activeRunId: RunId | null,
  pending?: PendingSend,
): boolean {
  return (
    !pending?.maintenance &&
    threadCanSteer(projection, {
      compactCommandIsActive: false,
      compactionRunning:
        activeRunId !== null &&
        projection.turnItems.some(
          (item) =>
            item.runId === activeRunId && item.type === "compaction" && item.status === "running",
        ),
      activeRunId,
    })
  );
}

/** How many messages are on their way into a thread, before the server has taken them. */
export const threadSendsInFlightAtom = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

interface ThreadSend extends ThreadRef {
  /** The send-mode menu's pick while a turn runs; else the follow-up setting. */
  readonly followUp?: ActiveTurnComposerAction | "approvalRedirect";
  readonly canSteer?: boolean;
  /** The model the composer shows; without it, the composer's pick. */
  readonly modelSelection?: ModelSelection | null;
}

/**
 * What a message sent now runs with: the composer's picks, else the thread's own; a busy thread
 * gets the follow-up setting (queue or steer). Null for a thread this device knows nothing about.
 */
export function resolveThreadSend(input: ThreadSend) {
  const projection = appAtomRegistry.get(environmentThreadDetails.threadAtom(input))?.projection;
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(input));
  const thread = projection?.thread ?? shell;
  if (!thread) return null;
  const settings = appAtomRegistry.get(composerSettingsAtom(input));
  const pick = input.modelSelection ?? settings.modelSelection;
  const key = scopedThreadKey(input);
  const pending = projection
    ? pendingSentTurn(appAtomRegistry.get(unechoedSendsAtom(key)), projection)
    : undefined;
  const running = pending !== undefined || composerThreadRunning(projection?.runs, shell);
  // The menu selection can predate dictation or an upload. An approval redirect follows a
  // successful decline, so the waiting turn can take it even when the menu offered only Queue.
  const redirect = input.followUp === "approvalRedirect";
  return {
    pick,
    running,
    ...(pick && !modelSelectionsEqual(pick, thread.modelSelection) ? { modelSelection: pick } : {}),
    runtimeMode: settings.runtimeMode ?? thread.runtimeMode,
    interactionMode: thread.interactionMode,
    dispatchMode: resolveComposerDispatchMode({
      running,
      alternateModifier: false,
      activeTurnDefault: redirect
        ? "steer"
        : (input.followUp ?? readPreferences().followUpBehavior),
      canSteer:
        (pending !== undefined || redirect || input.canSteer !== false) &&
        (projection === undefined ||
          canSteerTurn(projection, resolveActiveThreadRun(projection)?.id ?? null, pending)),
    }),
  };
}

/**
 * Sends `text` into an existing thread now, for a caller that answers with the result. The
 * composer's messages go through the outbox instead.
 */
export function sendMessage(input: ThreadSend & { readonly text: string }) {
  const send = resolveThreadSend(input);
  if (send === null) return Promise.resolve(null);
  const { pick, running: _running, ...settings } = send;
  const messageId = MessageId.make(randomUUID());
  const message = {
    messageId,
    role: "user" as const,
    text: input.text,
    attachments: [],
  };
  trackPendingSend(input, { messageId, maintenance: isNativeMaintenanceCommand(message) });
  const inFlight = threadSendsInFlightAtom(scopedThreadKey(input));
  appAtomRegistry.update(inFlight, (count) => count + 1);
  return runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
    environmentId: input.environmentId,
    input: {
      threadId: input.threadId,
      message,
      ...settings,
    },
  })
    .then((result) => {
      settlePendingSend(
        input,
        messageId,
        result._tag === "Success" ? result.value.sequence : undefined,
      );
      if (result._tag === "Success" && pick !== undefined) {
        updateComposerSettings(input, ({ modelSelection: current, ...rest }) =>
          current === pick ? rest : { ...rest, ...(current ? { modelSelection: current } : {}) },
        );
      }
      return result;
    })
    .catch((error: unknown) => {
      settlePendingSend(input, messageId);
      throw error;
    })
    .finally(() => appAtomRegistry.update(inFlight, (count) => count - 1));
}

/**
 * Starts a thread's subscription before its screen mounts, so the first page is on its way while
 * the push animates. Returns the release; the screen's own readers keep it alive once mounted.
 */
export function warmThread(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): () => void {
  return appAtomRegistry.mount(threadStateAtom(input.environmentId, input.threadId));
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
