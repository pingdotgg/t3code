import { msg, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { resolveMarkedText, type Marked } from "@t3tools/client-runtime/errors";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  attachmentUploadError,
  createAttachmentUploadRegistry,
} from "@t3tools/client-runtime/state/attachment-uploads";
import { verifyPersistedAttachmentUpload } from "@t3tools/client-runtime/state/attachments";
import { Atom } from "effect/reactivity";

import { uploadComposerAttachment } from "../lib/attachmentUpload";
import { retainComposerAttachmentFileForPreview } from "../lib/composerAttachmentPreviewRetention";
import {
  isFileBackedComposerAttachment,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import {
  composerAttachmentUploadKey,
  composerDraftEnvironmentId,
  canUploadComposerAttachment,
  type ComposerAttachmentUploadState,
} from "../lib/composerAttachmentUploadQueue";
import { scopedThreadKey } from "../lib/scopedEntities";
import { restoredNewTaskDraftKey } from "./new-task-draft-key";
import { appAtomRegistry } from "./atom-registry";
import { assetEnvironment } from "./assets";
import { environmentServerConfigsAtom } from "./server";
import {
  flattenQueuedThreadMessages,
  threadOutboxManager,
  modifyThreadOutboxMessage,
  type QueuedThreadMessage,
} from "./thread-outbox";
import { editingQueuedMessageIdsAtom, retryingQueuedMessageIdsAtom } from "./use-thread-outbox";
import {
  ComposerDraftPersistenceError,
  type ComposerDraft,
  composerDraftsAtom,
  composerDraftUploadSourcesAtom,
  ensureComposerDraftsLoaded,
  flushComposerDrafts,
  setComposerDraftAttachmentUpload,
} from "./use-composer-drafts";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";
import { workspaceConnections } from "./workspace";

const isComposerDraftPersistenceError = Schema.is(ComposerDraftPersistenceError);

export {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
} from "../lib/composerAttachmentUploadQueue";

export const composerAttachmentUploadsAtom = Atom.make<
  Readonly<Record<string, ComposerAttachmentUploadState>>
>({}).pipe(Atom.keepAlive);
const uploadStateAtom = Atom.family((key: string) =>
  Atom.map(composerAttachmentUploadsAtom, (states) => states[key]),
);
let uploadQueue: ReturnType<typeof createComposerUploadRegistry> | null = null;

export function useComposerAttachmentUploadState(
  environmentId: EnvironmentId | undefined,
  attachmentId: string,
) {
  return useAtomValue(
    uploadStateAtom(environmentId ? composerAttachmentUploadKey(environmentId, attachmentId) : ""),
  );
}

export function useQueuedUploadRetry(message: QueuedThreadMessage | undefined) {
  const m = useMessages();
  const retrying = useAtomValue(
    retryingQueuedMessageIdsAtom,
    (ids) => message && ids[message.messageId],
  );
  const detail =
    retrying && retrying !== true && retrying.message === message ? retrying.detail : null;
  return detail
    ? m(msg`The app will keep retrying automatically. ${{ error: resolveMarkedText(detail, m) }}`)
    : null;
}

export function retryComposerAttachmentUpload(environmentId: EnvironmentId, attachmentId: string) {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
  uploadQueue?.retry(composerAttachmentUploadKey(environmentId, attachmentId));
}

type ComposerAttachmentUploadRequest = {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftComposerAttachment;
};

export function composerAttachmentUploadRequests(input: {
  readonly drafts: Readonly<Record<string, Pick<ComposerDraft, "attachments" | "project">>>;
  readonly queuedMessagesByThreadKey: Parameters<typeof flattenQueuedThreadMessages>[0];
  /** An edited message's attachments upload through its editor draft. */
  readonly editingQueuedMessageIds: Readonly<Record<string, true>>;
  /** Every environment the client knows, so a draft key never resolves to a shorter connected prefix. */
  readonly knownEnvironmentIds: Iterable<EnvironmentId>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** Their running uploads go on. */
  readonly disconnectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly operableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onOfflineDraft?: (
    key: string,
    environmentId: EnvironmentId,
    attachments: ReadonlyArray<DraftComposerAttachment>,
    queued: boolean,
  ) => void;
  readonly serverConfigs: ReadonlyMap<
    EnvironmentId,
    Parameters<typeof canUploadComposerAttachment>[1]
  >;
}): ReadonlyArray<ComposerAttachmentUploadRequest> {
  const queued = flattenQueuedThreadMessages(input.queuedMessagesByThreadKey);
  const uploadable = (
    environmentId: EnvironmentId | null,
    attachments: ReadonlyArray<DraftComposerAttachment>,
    draftKey: string,
    inOutbox = false,
  ): ReadonlyArray<ComposerAttachmentUploadRequest> => {
    if (environmentId === null || attachments.length === 0) return [];
    const disconnected = input.disconnectedEnvironmentIds.has(environmentId);
    if (!input.connectedEnvironmentIds.has(environmentId)) {
      input.onOfflineDraft?.(draftKey, environmentId, attachments, inOutbox);
      if (!disconnected) return [];
    } else if (!input.operableEnvironmentIds.has(environmentId)) return [];
    return attachments
      .filter(
        (attachment) =>
          disconnected ||
          canUploadComposerAttachment(attachment, input.serverConfigs.get(environmentId)),
      )
      .map((attachment) => ({ environmentId, attachment }));
  };
  return [
    ...Object.entries(input.drafts).flatMap(([key, draft]) =>
      uploadable(
        composerDraftEnvironmentId(key, input.knownEnvironmentIds, queued, draft),
        draft.attachments,
        key,
      ),
    ),
    // Sending mid-upload hands the attachment to the outbox; requesting it here keeps that
    // upload running instead of aborting it for the outbox to start over.
    ...queued.flatMap((message) => {
      const editing = input.editingQueuedMessageIds[message.messageId];
      if (editing && input.connectedEnvironmentIds.has(message.environmentId)) return [];
      const requests = uploadable(
        message.environmentId,
        message.attachments.filter((attachment) => attachment.uploadedAttachmentId === undefined),
        message.creation
          ? restoredNewTaskDraftKey(message.messageId)
          : scopedThreadKey(message.environmentId, message.threadId),
        true,
      );
      return editing ? [] : requests;
    }),
  ];
}

function withUploadedAttachment(
  message: QueuedThreadMessage,
  uploaded: DraftComposerAttachment,
): QueuedThreadMessage | null {
  const awaiting = (attachment: DraftComposerAttachment) =>
    attachment.id === uploaded.id && attachment.uploadedAttachmentId === undefined;
  if (!message.attachments.some(awaiting)) return null;
  return {
    ...message,
    attachments: message.attachments.map((attachment) =>
      awaiting(attachment) ? uploaded : attachment,
    ),
  };
}

const recordQueuedAttachmentUpload = Effect.fn("ComposerAttachments.recordQueuedUpload")(function* (
  environmentId: EnvironmentId,
  uploaded: DraftComposerAttachment,
) {
  const editing = appAtomRegistry.get(editingQueuedMessageIdsAtom);
  const holders = flattenQueuedThreadMessages(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).filter(
    (message) =>
      message.environmentId === environmentId &&
      !editing[message.messageId] &&
      withUploadedAttachment(message, uploaded) !== null,
  );
  yield* Effect.forEach(
    holders,
    (message) =>
      Effect.tryPromise({
        // An editor that opened meanwhile owns the message; its draft records the upload.
        try: () =>
          modifyThreadOutboxMessage(message.messageId, (current) =>
            appAtomRegistry.get(editingQueuedMessageIdsAtom)[current.messageId]
              ? null
              : withUploadedAttachment(current, uploaded),
          ),
        catch: attachmentUploadError,
      }),
    { concurrency: "unbounded", discard: true },
  );
});

// Each connected environment's session is read here so a granted or revoked
// operate scope re-syncs the queue.
const composerAttachmentUploadPlanAtom = Atom.make((get) => {
  const environments = get(workspaceConnections.environmentsAtom);
  const connected = environments.filter(
    (environment) => environment.connectionState === "connected",
  );
  const operableEnvironmentIds = new Set<EnvironmentId>();
  for (const { environmentId } of connected) {
    if (
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    ) {
      operableEnvironmentIds.add(environmentId);
    }
  }
  const offline = new Map<string, Map<string, Marked>>();
  const previous = Option.getOrUndefined(get.self<{ offline: typeof offline }>());
  // A switched off environment is "available" and stops its uploads.
  const disconnected = new Set(
    environments
      .filter(({ connectionState }) => !["connected", "available"].includes(connectionState))
      .map((environment) => environment.environmentId),
  );
  const requests = composerAttachmentUploadRequests({
    drafts: get(composerDraftUploadSourcesAtom),
    // Snapshot advice before sync lets go of a failed upload.
    onOfflineDraft(key, environmentId, attachments, queued) {
      const owner = queued ? `queued:${key}` : key;
      const states = get.once(composerAttachmentUploadsAtom);
      const failures = offline.get(owner) ?? new Map<string, Marked>();
      for (const attachment of attachments) {
        const id = composerAttachmentUploadKey(environmentId, attachment.id);
        const state = states[id];
        if (state && state.status !== "failed") continue;
        const advice =
          state?.advice ??
          previous?.offline.get(key)?.get(id) ??
          previous?.offline.get(`queued:${key}`)?.get(id);
        if (advice) failures.set(id, advice);
      }
      if (failures.size) offline.set(owner, failures);
    },
    queuedMessagesByThreadKey: get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
    editingQueuedMessageIds: get(editingQueuedMessageIdsAtom),
    knownEnvironmentIds: environments.map((environment) => environment.environmentId),
    connectedEnvironmentIds: new Set(connected.map((environment) => environment.environmentId)),
    disconnectedEnvironmentIds: disconnected,
    operableEnvironmentIds,
    serverConfigs: get(environmentServerConfigsAtom),
  });
  return { requests, disconnected, offline };
}).pipe(Atom.withLabel("mobile:composer-attachment-upload-requests"));

export const offlineAttachmentAdviceAtom = Atom.family((draftKey: string) =>
  Atom.map(
    composerAttachmentUploadPlanAtom,
    (plan) => plan.offline.get(draftKey)?.values().next().value,
  ),
);

/** Saves a finished upload's id on every draft and queued message holding the attachment. */
const recordComposerAttachmentUpload = Effect.fn("ComposerAttachments.recordUpload")(function* (
  request: ComposerAttachmentUploadRequest,
  uploadedId: string,
) {
  const { environmentId, attachment } = request;
  const uploaded: DraftComposerAttachment = {
    ...attachment,
    uploadedAttachmentId: uploadedId,
    uploadEnvironmentId: environmentId,
  };
  const queued = flattenQueuedThreadMessages(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  );
  const knownEnvironmentIds = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .map((environment) => environment.environmentId);
  let draftsChanged = false;
  for (const [key, draft] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
    if (
      composerDraftEnvironmentId(key, knownEnvironmentIds, queued, draft) === environmentId &&
      draft.attachments.some((candidate) => candidate.id === attachment.id)
    ) {
      draftsChanged = setComposerDraftAttachmentUpload(key, uploaded) || draftsChanged;
    }
  }
  yield* recordQueuedAttachmentUpload(environmentId, uploaded);
  if (!draftsChanged) return;
  // A failed draft save only costs a re-upload after restart; the outbox saves its own references.
  yield* Effect.tryPromise({ try: () => flushComposerDrafts(), catch: attachmentUploadError }).pipe(
    Effect.catchIf(
      (error) => isComposerDraftPersistenceError(error.cause),
      (error) =>
        Effect.logWarning(
          "[composer-attachments] could not save the uploaded reference",
          error.cause,
        ),
    ),
  );
});

const createComposerUploadRegistry = () =>
  createAttachmentUploadRegistry<ComposerAttachmentUploadRequest>({
    key: (request) => composerAttachmentUploadKey(request.environmentId, request.attachment.id),
    environmentId: (request) => request.environmentId,
    concurrencyPerEnvironment: 3,
    address: ({ environmentId }) =>
      Option.getOrUndefined(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      )?.httpBaseUrl,
    onChange: (states) => appAtomRegistry.set(composerAttachmentUploadsAtom, states),
    // The file stays on disk while its upload reads it, even if its draft lets go meanwhile.
    upload: ({ environmentId, attachment }, reportProgress) =>
      Effect.acquireUseRelease(
        Effect.sync(() =>
          isFileBackedComposerAttachment(attachment)
            ? retainComposerAttachmentFileForPreview(attachment)
            : undefined,
        ),
        () => uploadComposerAttachment(environmentId, attachment, reportProgress),
        (release) => Effect.sync(() => release?.()),
      ),
    onUploaded: recordComposerAttachmentUpload,
  });

function composerAttachmentUploads() {
  uploadQueue ??= createComposerUploadRegistry();
  return uploadQueue;
}

/** Every send uploads through here, so it joins the composer's upload of the same attachment. */
export const uploadComposerAttachmentShared = Effect.fn("ComposerAttachments.uploadForSend")(
  function* (environmentId: EnvironmentId, attachment: DraftComposerAttachment) {
    const uploads = composerAttachmentUploads();
    const request = { environmentId, attachment };
    const key = composerAttachmentUploadKey(environmentId, attachment.id);
    // An upload that finished earlier can outlive the server's pending-upload sweep.
    const finishedEarlier = uploads.status(key)?.status === "ready";
    const uploadedId = yield* uploads.upload(request);
    if (!finishedEarlier) return uploadedId;
    const verification = yield* verifyPersistedAttachmentUpload({
      registry: appAtomRegistry,
      createAssetUrl: assetEnvironment.createUrl,
      environmentId,
      attachmentId: uploadedId,
    });
    if (verification.status === "verified") return uploadedId;
    if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
    // Starting over verifies the saved id again and uploads the bytes when it is gone.
    uploads.restart(key);
    return yield* uploads.upload(request);
  },
);

/**
 * Uploads draft and queued attachments to their environment as soon as it is connected and
 * operable. The queue follows the requests atom for its whole lifetime.
 */
export function createComposerAttachmentUploadWorker(
  requestsAtom: Atom.Atom<{
    readonly requests: ReadonlyArray<ComposerAttachmentUploadRequest>;
    readonly disconnected: ReadonlySet<EnvironmentId>;
  }> = composerAttachmentUploadPlanAtom,
) {
  ensureComposerDraftsLoaded();
  const queue = composerAttachmentUploads();
  const unsubscribe = appAtomRegistry.subscribe(
    requestsAtom,
    ({ requests, disconnected }) => queue.sync(requests, disconnected),
    { immediate: true },
  );
  return {
    queue,
    dispose: () => {
      unsubscribe();
      queue.dispose();
      if (uploadQueue === queue) uploadQueue = null;
    },
  };
}

export function installComposerAttachmentUploads(): () => void {
  return createComposerAttachmentUploadWorker().dispose;
}
