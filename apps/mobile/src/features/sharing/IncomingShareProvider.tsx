import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  isProviderNativeSubagentThread,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  clearSharedPayloads,
  getResolvedSharedPayloadsAsync,
  getSharedPayloads,
  type ResolvedSharePayload,
  type SharePayload,
} from "expo-sharing";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { CommonActions } from "@react-navigation/native";

import {
  buildIncomingShareDraft,
  isOwnedShareFileUri,
  selectIncomingShareAttachmentsForServer,
  type IncomingShareDestination,
  type IncomingShareDraft,
} from "./incoming-share-model";
import { createIncomingSharePayloadReader } from "./incoming-share-native";
import { IncomingShareInbox } from "./incoming-share-inbox";
import { persistComposerAttachmentFile } from "../../lib/composerImages";
import { subscribeAppActive } from "../../lib/appState";
import { coalescedRun } from "../../lib/coalescedRun";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentCatalog } from "../../connection/catalog";
import { selectWorkspaceDetail } from "../layout/workspace/workspace-detail-selection";
import {
  hydrateWorkspaceSelections,
  isWorkspaceSelectionsHydrated,
  lastOpenedWorkspaceThread,
  workspaceSelectionCheck,
} from "../layout/workspace/workspace-selection-store";
import { incomingShareReceiptId, makeIncomingShareImports } from "../threads/incomingShareImport";
import { liveNewTaskFlowKeys, newTaskFlowKey } from "../threads/new-task-flow-state";
import { appAtomRegistry } from "../../state/atom-registry";
import { loadResizeImageAttachments } from "../../state/preferences";
import { getQueuedRunEdit, queuedRunEditsAtom } from "../../state/queued-run-edit";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScopeDenied } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreads, environmentThreadShells } from "../../state/threads";
import {
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  persistComposerDrafts,
  scheduleUnusedComposerAttachmentCleanup,
  undoComposerDraftMerge,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  liveThreadRouteRef,
  liveThreadShareFlowKeys,
  resolveIncomingSharePresentation,
  type IncomingSharePresentationAction,
  type IncomingShareThreadTarget,
} from "./incoming-share-presentation";
import {
  loadIncomingShareDrafts,
  removeIncomingShareDraft,
  writeIncomingShareDraft,
} from "./incoming-share-storage";

function receiveSharingEnabled(): boolean {
  if (Platform.OS === "android") {
    return true;
  }
  if (Platform.OS !== "ios") {
    return false;
  }
  return Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;
}

const getIncomingSharePayloads = createIncomingSharePayloadReader({
  platform: Platform.OS,
  readPayloads: getSharedPayloads,
});

async function resolvedPayloadsForFiles(): Promise<ReadonlyArray<ResolvedSharePayload>> {
  try {
    return await getResolvedSharedPayloadsAsync();
  } catch (error) {
    // Raw iOS copied file URLs remain usable; Android's File API can read content URIs when resolution fails.
    console.warn("[incoming-share] could not resolve shared file metadata", error);
    return [];
  }
}

async function incomingShareIdForPayloads(payloads: ReadonlyArray<SharePayload>): Promise<string> {
  const fingerprint = JSON.stringify(
    payloads.map((payload) => ({
      shareType: payload.shareType,
      mimeType: payload.mimeType ?? null,
      value: payload.value,
    })),
  );
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, fingerprint);
  return `share-${digest}`;
}

async function readBase64(uri: string): Promise<string> {
  const { File } = await import("expo-file-system");
  return new File(uri).base64();
}

async function readFileSize(uri: string): Promise<number | null> {
  const { File } = await import("expo-file-system");
  return new File(uri).size ?? null;
}

/** `persisted` marks a copy this app saved itself, which needs no ownership check. */
async function removeOwnedFile(uri: string, persisted = false): Promise<void> {
  if (!uri.startsWith("file:")) {
    return;
  }
  try {
    const { File, Paths } = await import("expo-file-system");
    // Delete only app-owned files; iOS open-in-place shares can reference the sender's original.
    const owned =
      persisted ||
      isOwnedShareFileUri(uri, {
        platform: Platform.OS,
        cacheUri: Paths.cache.uri,
        otherRootUris: [
          Paths.document.uri,
          ...Object.values(Paths.appleSharedContainers ?? {}).map((directory) => directory.uri),
        ],
      });
    if (!owned) {
      return;
    }
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch (error) {
    console.warn("[incoming-share] could not remove temporary shared file", error);
  }
}

async function removeReplayedPayloadFiles(payloads: ReadonlyArray<SharePayload>): Promise<void> {
  const uris = new Set<string>();
  for (const payload of payloads) {
    if (["image", "file", "audio", "video"].includes(payload.shareType)) {
      uris.add(payload.value);
    }
  }
  if (uris.size === 0) {
    return;
  }
  const resolvedPayloads = payloads.some((payload) =>
    ["file", "audio", "video"].includes(payload.shareType),
  )
    ? []
    : await resolvedPayloadsForFiles();
  for (const payload of resolvedPayloads) {
    if (["image", "file", "audio", "video"].includes(payload.shareType) && payload.contentUri) {
      uris.add(payload.contentUri);
    }
  }
  await Promise.all([...uris].map((uri) => removeOwnedFile(uri)));
}

// Share the queue across remounts so lifecycle notifications cannot ingest one handoff twice.
const incomingShareInbox = new IncomingShareInbox({
  loadDrafts: loadIncomingShareDrafts,
  writeDraft: writeIncomingShareDraft,
  removeDraft: removeIncomingShareDraft,
  getPayloads: getIncomingSharePayloads,
  clearPayloads: clearSharedPayloads,
  buildDraft: async ({ payloads, id, createdAt }) => {
    const cleanupUris = new Set<string>();
    const persistedUris = new Set<string>();
    const hasGenericFilePayload = payloads.some((payload) =>
      ["file", "audio", "video"].includes(payload.shareType),
    );
    const resolvedPayloads =
      !hasGenericFilePayload && payloads.some((payload) => payload.shareType === "image")
        ? await resolvedPayloadsForFiles()
        : [];
    const draft = await buildIncomingShareDraft({
      payloads,
      resolvedPayloads,
      fileReader: {
        readBase64,
        persistFile: async (uri, name) => {
          const persistedUri = await persistComposerAttachmentFile(
            uri,
            name,
            PROVIDER_SEND_TURN_MAX_FILE_BYTES,
          );
          persistedUris.add(persistedUri);
          return persistedUri;
        },
        readSize: readFileSize,
        removeOwnedFile: (uri) => {
          cleanupUris.add(uri);
        },
      },
      id,
      createdAt,
      resizeImages: await loadResizeImageAttachments(),
    });
    return {
      draft,
      cleanup: async () => {
        await Promise.all(
          [...cleanupUris].map((uri) => removeOwnedFile(uri, persistedUris.has(uri))),
        );
      },
      rollback: async () => {
        await Promise.all([...persistedUris].map((uri) => removeOwnedFile(uri, true)));
      },
    };
  },
  cleanupReplayedPayloads: removeReplayedPayloadFiles,
  idForPayloads: incomingShareIdForPayloads,
  now: () => new Date().toISOString(),
  onClearError: (error) => {
    console.warn("[incoming-share] could not acknowledge native payload", error);
  },
  onCleanupError: (error) => {
    console.warn("[incoming-share] could not remove temporary shared file", error);
  },
});

interface IncomingShareSnapshot {
  readonly drafts: ReadonlyArray<IncomingShareDraft>;
  readonly isLoading: boolean;
}

let snapshot: IncomingShareSnapshot = { drafts: [], isLoading: true };
const snapshotListeners = new Set<() => void>();
let presentation = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
const rejectedThreadShares = new Map<string, Set<string>>();
const releasingThreadReservations = new Set<string>();
const failedThreadReservationReleases = new Set<string>();
let waitingThreadShare: {
  readonly key: string;
  readonly shareId: string;
  readonly thread: IncomingShareThreadTarget;
  readonly flowKey: string;
  readonly stop: () => void;
} | null = null;

function stopWaitingForThreadShare(): void {
  waitingThreadShare?.stop();
  waitingThreadShare = null;
}

function releaseStaleThreadReservation(
  share: IncomingShareDraft,
  destination: IncomingShareDestination,
  manual = false,
): void {
  if (!manual && failedThreadReservationReleases.has(share.id)) return;
  if (releasingThreadReservations.has(share.id)) return;
  if (incomingShareImports.isShareActive(share.id)) return;
  failedThreadReservationReleases.delete(share.id);
  releasingThreadReservations.add(share.id);
  void (async () => {
    await waitForComposerDraftsLoaded();
    if (incomingShareImports.isShareActive(share.id)) return;
    const reservedDraftKey =
      destination.threadId !== undefined
        ? scopedThreadKey(
            EnvironmentId.make(destination.environmentId),
            ThreadId.make(destination.threadId),
          )
        : null;
    const receipt = incomingShareReceiptId(share.id, share.createdAt);
    const reservedDraft =
      reservedDraftKey !== null ? getComposerDraftSnapshot(reservedDraftKey) : null;
    const alreadyMerged =
      reservedDraft !== null &&
      (reservedDraft.importedShareIds?.includes(receipt) === true ||
        reservedDraft.importedShareIds?.includes(share.id) === true);
    if (alreadyMerged) {
      await persistComposerDrafts();
      await consumeShare(share.id);
      const retainedIds = new Set(reservedDraft.attachments.map((attachment) => attachment.id));
      scheduleUnusedComposerAttachmentCleanup(
        share.attachments.filter((attachment) => !retainedIds.has(attachment.id)),
      );
      return;
    }
    await releaseShareReservation(share.id, destination);
  })()
    .catch((error) => {
      console.warn("[incoming-share] could not release stale thread reservation", error);
      failedThreadReservationReleases.add(share.id);
      Dialog.alert(
        m(msg("Could not import shared content")),
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : m(msg("The shared content could not be restored safely.")),
        [
          {
            text: m(msg("Dismiss")),
            style: "cancel",
            onPress: () => {
              failedThreadReservationReleases.delete(share.id);
              presentation = { presentedShareId: null, dismissedShareId: share.id };
            },
          },
          {
            text: m(msg("Retry")),
            onPress: () => releaseStaleThreadReservation(share, destination, true),
          },
        ],
      );
    })
    .finally(() => {
      releasingThreadReservations.delete(share.id);
    });
}

function rejectedThreadKey(thread: IncomingShareThreadTarget): string {
  return JSON.stringify([thread.environmentId, thread.threadId]);
}

function isRejectedThreadShare(shareId: string, thread: IncomingShareThreadTarget): boolean {
  return rejectedThreadShares.get(shareId)?.has(rejectedThreadKey(thread)) === true;
}

function markRejectedThreadShare(shareId: string, thread: IncomingShareThreadTarget): void {
  let set = rejectedThreadShares.get(shareId);
  if (!set) {
    set = new Set();
    rejectedThreadShares.set(shareId, set);
  }
  set.add(rejectedThreadKey(thread));
}

function inspectThreadForIncomingShare(
  candidate: IncomingShareThreadTarget,
  shareId: string,
  readDetail: boolean,
):
  | { readonly status: "ineligible" }
  | { readonly status: "pending" }
  | { readonly status: "ready"; readonly projectId: string } {
  if (!candidate.environmentId || !candidate.threadId) {
    return { status: "ineligible" };
  }
  if (isRejectedThreadShare(shareId, candidate)) {
    return { status: "ineligible" };
  }
  if (!workspaceSelectionCheck.thread(candidate)) {
    return { status: "ineligible" };
  }
  const environmentId = EnvironmentId.make(candidate.environmentId);
  const threadId = ThreadId.make(candidate.threadId);
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (catalog.isReady && catalog.entries.get(environmentId)?.enabled === false) {
    return { status: "ineligible" };
  }
  if (readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope)) {
    return { status: "ineligible" };
  }
  const ref = { environmentId, threadId };
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (shell !== null) {
    if (
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      isProviderNativeSubagentThread(shell.source) ||
      threadHandoffClosesComposer(shell.handoff)
    ) {
      return { status: "ineligible" };
    }
    return { status: "ready", projectId: String(shell.projectId) };
  }
  const detailAtom = environmentThreads.stateAtom(environmentId, threadId);
  if (readDetail || appAtomRegistry.getNodes().has(detailAtom)) {
    const detailResult = appAtomRegistry.get(detailAtom);
    if (AsyncResult.isFailure(detailResult)) {
      return { status: "ineligible" };
    }
    const detailState = Option.getOrNull(AsyncResult.value(detailResult));
    if (detailState?.status === "deleted") {
      return { status: "ineligible" };
    }
    const detail = detailState ? Option.getOrNull(detailState.data) : null;
    if (detail !== null) {
      if (
        detail.thread.archivedAt !== null ||
        detail.thread.deletedAt !== null ||
        isProviderNativeSubagentThread(detail.thread) ||
        threadHandoffClosesComposer(detail.thread.handoff)
      ) {
        return { status: "ineligible" };
      }
      return { status: "ready", projectId: String(detail.thread.projectId) };
    }
    if (detailState && Option.isSome(detailState.error)) {
      return { status: "ineligible" };
    }
  }
  return { status: "pending" };
}

function resolveEligibleShareThreadTarget(
  route: { readonly name: string; readonly params?: object } | undefined,
  pendingShare: IncomingShareDraft | null,
): IncomingShareThreadTarget | null {
  if (pendingShare === null) return null;
  if (pendingShare.destination !== undefined) {
    if (pendingShare.destination.threadId === undefined) return null;
    const reserved = {
      environmentId: pendingShare.destination.environmentId,
      threadId: pendingShare.destination.threadId,
    };
    return inspectThreadForIncomingShare(reserved, pendingShare.id, false).status === "ineligible"
      ? null
      : reserved;
  }
  const candidate = liveThreadRouteRef(route) ?? lastOpenedWorkspaceThread();
  if (candidate === null) return null;
  if (inspectThreadForIncomingShare(candidate, pendingShare.id, false).status === "ineligible") {
    if (
      waitingThreadShare !== null &&
      waitingThreadShare.shareId === pendingShare.id &&
      waitingThreadShare.thread.environmentId === candidate.environmentId &&
      waitingThreadShare.thread.threadId === candidate.threadId
    ) {
      markRejectedThreadShare(pendingShare.id, candidate);
      if (presentation.presentedShareId === pendingShare.id) {
        presentation = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
      }
    }
    return null;
  }
  return candidate;
}

function watchThreadShareReadiness(
  action: Extract<IncomingSharePresentationAction, { readonly kind: "hand-to-thread" }>,
): void {
  const key = `${action.shareId}:${action.flowKey}`;
  if (waitingThreadShare?.key === key) return;
  stopWaitingForThreadShare();
  const environmentId = EnvironmentId.make(action.thread.environmentId);
  const threadId = ThreadId.make(action.thread.threadId);
  const ref = { environmentId, threadId };
  const onUpdate = () => presentPendingIncomingShare();
  const stops = [
    appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(ref), onUpdate),
    appAtomRegistry.subscribe(environmentThreads.stateAtom(environmentId, threadId), onUpdate),
    appAtomRegistry.subscribe(environmentShell.stateAtom(environmentId), onUpdate),
    appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onUpdate),
    appAtomRegistry.subscribe(environmentSession.sessionStateAtom(environmentId), onUpdate),
    appAtomRegistry.subscribe(serverEnvironment.configValueAtom(environmentId), onUpdate),
    appAtomRegistry.subscribe(queuedRunEditsAtom, onUpdate),
    appAtomRegistry.subscribe(incomingShareImports.inFlightAtom(action.flowKey), onUpdate),
  ];
  waitingThreadShare = {
    key,
    shareId: action.shareId,
    thread: action.thread,
    flowKey: action.flowKey,
    stop: () => {
      for (const stop of stops) stop();
    },
  };
}

function importShareIntoOpenThread(
  action: Extract<IncomingSharePresentationAction, { readonly kind: "hand-to-thread" }>,
): void {
  const inspection = inspectThreadForIncomingShare(action.thread, action.shareId, true);
  const share = snapshot.drafts.find((draft) => draft.id === action.shareId) ?? null;
  if (inspection.status === "ineligible") {
    stopWaitingForThreadShare();
    markRejectedThreadShare(action.shareId, action.thread);
    if (presentation.presentedShareId === action.shareId) {
      presentation = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
    }
    if (share?.destination?.threadId !== undefined) {
      releaseStaleThreadReservation(share, share.destination);
      return;
    }
    presentPendingIncomingShare();
    return;
  }
  if (share === null) {
    stopWaitingForThreadShare();
    return;
  }
  const environmentId = EnvironmentId.make(action.thread.environmentId);
  const threadId = ThreadId.make(action.thread.threadId);
  const threadKey = scopedThreadKey(environmentId, threadId);
  const needsServerConfig =
    share.attachments.some((attachment) => attachment.type === "file") &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) === null;
  const editingQueuedRun = getQueuedRunEdit(threadKey) !== null;
  const inFlight = appAtomRegistry.get(incomingShareImports.inFlightAtom(action.flowKey));
  if (inspection.status === "pending" || needsServerConfig || editingQueuedRun || inFlight) {
    watchThreadShareReadiness(action);
    return;
  }
  stopWaitingForThreadShare();
  incomingShareImports.start({
    flowKey: action.flowKey,
    routeKey: action.routeKey,
    draftKey: threadKey,
    destination: {
      environmentId: action.thread.environmentId,
      projectId: inspection.projectId,
      threadId: action.thread.threadId,
    },
    shareId: action.shareId,
  });
}

// A share that arrives while a new-task draft is on screen goes into that draft, by its flow key.
const handedSharesAtom = Atom.make<Readonly<Record<string, string>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:incoming-share-handed"),
);

/** The share handed to the open draft of `flowKey`, if any. */
export const handedShareIdAtom = Atom.family((flowKey: string) =>
  Atom.make((get) => get(handedSharesAtom)[flowKey] ?? null).pipe(
    Atom.withLabel("mobile:incoming-share-handed:flow"),
  ),
);

export const noHandedShareIdAtom = Atom.make<string | null>(null).pipe(
  Atom.withLabel("mobile:incoming-share-handed:none"),
);

function isPendingShare(shareId: string | undefined): boolean {
  return shareId !== undefined && snapshot.drafts.some((draft) => draft.id === shareId);
}

/** Hands the oldest pending share to the draft on screen once that draft's own imports finished. */
function handPendingShareToOpenDraft(route: { readonly key: string; readonly params?: object }) {
  const pendingShareId = snapshot.drafts[0]?.id;
  const flowKey = newTaskFlowKey(route);
  if (pendingShareId === undefined || flowKey === undefined) return;
  const draft = (route.params as { draft?: { incomingShareId?: string | string[] } }).draft;
  const routeShareId = Array.isArray(draft?.incomingShareId)
    ? draft.incomingShareId[0]
    : draft?.incomingShareId;
  const handed = appAtomRegistry.get(handedSharesAtom);
  if (isPendingShare(routeShareId) || isPendingShare(handed[flowKey])) return;
  if (Object.values(handed).includes(pendingShareId)) return;
  appAtomRegistry.set(handedSharesAtom, { ...handed, [flowKey]: pendingShareId });
}

function publish(drafts: ReadonlyArray<IncomingShareDraft>) {
  snapshot = { drafts, isLoading: false };
  const liveShareIds = new Set(drafts.map((draft) => draft.id));
  for (const shareId of rejectedThreadShares.keys()) {
    if (!liveShareIds.has(shareId)) rejectedThreadShares.delete(shareId);
  }
  for (const shareId of failedThreadReservationReleases) {
    if (!liveShareIds.has(shareId)) failedThreadReservationReleases.delete(shareId);
  }
  for (const listener of snapshotListeners) listener();
  presentPendingIncomingShare();
}

function subscribeIncomingShares(onChange: () => void) {
  snapshotListeners.add(onChange);
  return () => {
    snapshotListeners.delete(onChange);
  };
}

function getIncomingShareSnapshot() {
  return snapshot;
}

function reportRefreshFailure(cause: unknown) {
  console.warn(
    "[incoming-share] refresh failed",
    cause,
    cause instanceof Error ? cause.cause : null,
  );
  const error =
    cause instanceof Error ? cause : new Error(m(msg("Could not import shared content.")));
  Dialog.alert(m(msg("Could not import shared content")), error.message, [
    { text: m(msg("Dismiss")), style: "cancel" },
    { text: m(msg("Retry")), onPress: () => void refreshIncomingShares() },
  ]);
}

// A resume while a refresh runs may carry a native handoff that refresh already
// passed, so it queues one more refresh instead of joining the running one.
const refreshIncomingShares = coalescedRun(async () => {
  const enabled = receiveSharingEnabled();
  try {
    publish(await incomingShareInbox.refresh({ ingestNative: enabled }));
  } catch (cause) {
    const persisted = await incomingShareInbox.refresh({ ingestNative: false }).catch(() => null);
    publish(persisted ?? snapshot.drafts);
    reportRefreshFailure(cause);
  }
});

/**
 * Routes the oldest pending share to an open draft, the active or last opened
 * chat, or a new-task draft unless the user already dismissed it. Runs whenever
 * the inbox or the root navigation state changes.
 */
export function presentPendingIncomingShare(): void {
  if (!rootNavigationRef.isReady()) return;
  const state = rootNavigationRef.getRootState();
  if (!state) return;
  const pendingShare = snapshot.drafts[0] ?? null;
  if (pendingShare !== null && !isWorkspaceSelectionsHydrated()) {
    void hydrateWorkspaceSelections().then(() => presentPendingIncomingShare());
    return;
  }
  const route = state.routes[state.index];
  if (
    pendingShare?.destination?.threadId !== undefined &&
    presentation.dismissedShareId !== pendingShare.id &&
    !incomingShareImports.isShareActive(pendingShare.id) &&
    inspectThreadForIncomingShare(
      {
        environmentId: pendingShare.destination.environmentId,
        threadId: pendingShare.destination.threadId,
      },
      pendingShare.id,
      false,
    ).status === "ineligible"
  ) {
    stopWaitingForThreadShare();
    if (presentation.presentedShareId === pendingShare.id) {
      presentation = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
    }
    releaseStaleThreadReservation(pendingShare, pendingShare.destination);
    return;
  }
  const targetThread = resolveEligibleShareThreadTarget(route, pendingShare);
  const resolved = resolveIncomingSharePresentation(presentation, {
    route,
    pendingShare,
    targetThread,
  });
  presentation = resolved.state;
  switch (resolved.action.kind) {
    case "none":
      stopWaitingForThreadShare();
      return;
    case "hand-to-draft":
      stopWaitingForThreadShare();
      if (route) handPendingShareToOpenDraft(route);
      return;
    case "hand-to-thread":
      importShareIntoOpenThread(resolved.action);
      return;
    case "open-thread":
      stopWaitingForThreadShare();
      rootNavigationRef.dispatch(
        selectWorkspaceDetail({
          name: "Thread",
          params: {
            environmentId: resolved.action.thread.environmentId,
            threadId: resolved.action.thread.threadId,
          },
        }),
      );
      return;
    case "open-draft":
      stopWaitingForThreadShare();
      rootNavigationRef.dispatch(
        selectWorkspaceDetail({
          name: "Thread",
          params: {
            draft: {
              incomingShareId: resolved.action.shareId,
              ...(resolved.action.destination !== undefined
                ? {
                    environmentId: resolved.action.destination.environmentId,
                    projectId: resolved.action.destination.projectId,
                  }
                : {}),
            },
          },
        }),
      );
      return;
  }
}

/** App-lifetime: loads the inbox and re-ingests native handoffs on every resume. */
export function startIncomingShareInbox(): () => void {
  void refreshIncomingShares();
  return receiveSharingEnabled()
    ? subscribeAppActive(() => void refreshIncomingShares())
    : () => {};
}

async function consumeShare(shareId: string) {
  publish(await incomingShareInbox.consume(shareId));
}

async function reserveShare(shareId: string, destination: IncomingShareDestination) {
  publish(await incomingShareInbox.reserve(shareId, destination));
}

async function releaseShareReservation(
  shareId: string,
  expectedDestination: IncomingShareDestination,
) {
  publish(await incomingShareInbox.releaseReservation(shareId, expectedDestination));
}

/** Moves shares into draft and thread composers; see makeIncomingShareImports. */
export const incomingShareImports = makeIncomingShareImports({
  registry: appAtomRegistry,
  getShare: (shareId) => snapshot.drafts.find((draft) => draft.id === shareId) ?? null,
  waitForDraftsLoaded: waitForComposerDraftsLoaded,
  reserve: reserveShare,
  release: releaseShareReservation,
  consume: consumeShare,
  readDraft: getComposerDraftSnapshot,
  undoMerge: undoComposerDraftMerge,
  mergeIntoDraft: mergeComposerDraftContent,
  selectAttachments: (share, environmentId) =>
    selectIncomingShareAttachmentsForServer({
      attachments: share.attachments,
      serverConfig: appAtomRegistry.get(
        serverEnvironment.configValueAtom(EnvironmentId.make(environmentId)),
      ),
    }),
  releaseUnusedAttachments: scheduleUnusedComposerAttachmentCleanup,
  onWarnings: (warnings) => {
    Dialog.alert(m(msg("Some shared content was skipped")), warnings.join("\n"));
  },
  onImportFailure: (target, error) => {
    Dialog.alert(
      m(msg("Could not import shared content")),
      error instanceof Error
        ? (errorDisplayMessage(error, m) ?? error.message)
        : m(msg("The shared content could not be saved.")),
      [
        {
          text: m(msg("Cancel import")),
          style: "cancel",
          onPress: () => void incomingShareImports.cancel(target),
        },
        { text: m(msg("Retry")), onPress: () => incomingShareImports.retry(target) },
      ],
      { cancelable: false },
    );
  },
  onCancelFailure: (target, error) => {
    Dialog.alert(
      m(msg("Could not cancel import")),
      error instanceof Error
        ? (errorDisplayMessage(error, m) ?? error.message)
        : m(msg("The shared content could not be restored safely.")),
      [
        { text: m(msg("Retry import")), onPress: () => incomingShareImports.retry(target) },
        { text: m(msg("Retry cancel")), onPress: () => void incomingShareImports.cancel(target) },
      ],
      { cancelable: false },
    );
  },
  leave: (target) => {
    if (target.destination.threadId !== undefined) {
      stopWaitingForThreadShare();
      presentation = { presentedShareId: null, dismissedShareId: target.shareId };
      return;
    }
    rootNavigationRef.dispatch({
      ...CommonActions.goBack(),
      source: target.routeKey,
      target: rootNavigationRef.getRootState()?.key,
    });
  },
});

/** Abandons the share imports of draft and thread routes that left the stack. */
export function pruneIncomingShareImports(state: Parameters<typeof liveNewTaskFlowKeys>[0]) {
  const live = new Set([...liveNewTaskFlowKeys(state), ...liveThreadShareFlowKeys(state)]);
  if (waitingThreadShare !== null && !live.has(waitingThreadShare.flowKey)) {
    stopWaitingForThreadShare();
  }
  void incomingShareImports.prune(live);
  const handed = appAtomRegistry.get(handedSharesAtom);
  if (Object.keys(handed).some((flowKey) => !live.has(flowKey))) {
    appAtomRegistry.set(
      handedSharesAtom,
      Object.fromEntries(Object.entries(handed).filter(([flowKey]) => live.has(flowKey))),
    );
  }
}

export function useIncomingShare() {
  const { drafts, isLoading } = useSyncExternalStore(
    subscribeIncomingShares,
    getIncomingShareSnapshot,
  );
  return {
    pendingShare: drafts[0] ?? null,
    isLoading,
    getShare: (shareId: string) => drafts.find((draft) => draft.id === shareId) ?? null,
    releaseShareReservation,
  };
}
