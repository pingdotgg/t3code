import { useAtomValue } from "@effect/atom-react";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { IMAGE_ATTACHMENT_MAX_EDGE } from "@t3tools/client-runtime/image-attachment-size";
import {
  attachmentUploadError,
  type AttachmentUploadStatus,
  createAttachmentUploadRegistry,
} from "@t3tools/client-runtime/state/attachment-uploads";
import {
  clampFileAttachmentUploadBytes,
  createAttachmentEnvironmentAtoms,
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import {
  encodeSpeechWav,
  m4aRecordingName,
  type SelectableAudioModel,
  voiceMessageDuration,
} from "@t3tools/shared/speech";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type ChatFileAttachment,
  type ChatImageAttachment,
  type EnvironmentId,
  getProviderAttachmentLimitError,
  type PastedTextAttachmentSource,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type ServerConfig,
} from "@t3tools/contracts";
import { T3UIKit, type PickedAttachment } from "app-t3uikit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { type MessageResolver, m as mNow } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { showAlert, showCameraError } from "../ui/uikit.ts";
import { discardAttachmentFiles } from "./attachmentCache.ts";
import { assetEnvironment } from "./assets.ts";
import {
  completedDraftUploads,
  flushComposerDrafts,
  readComposerDraft,
  setNewChatTarget,
} from "./composerDrafts.ts";
import { environmentPresentations } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "./server.ts";

/** A picked photo, video or file waiting in a composer, copied into the app's cache. */
export type DraftAttachment = PickedAttachment & {
  readonly id: string;
  readonly kind: "image" | "video" | "file";
  readonly source?: PastedTextAttachmentSource;
};

type Draft = {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftAttachment>;
};
type UploadRequest = {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftAttachment & { readonly uploadedAttachmentId?: string };
};

type UnsentDraft = {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<UploadRequest["attachment"]>;
};

const EMPTY: ReadonlyArray<DraftAttachment> = [];
const draftsAtom = Atom.make<Readonly<Record<string, Draft>>>({}).pipe(Atom.keepAlive);
/** The outbox's unsent chats. Their uploads are held like a draft's, so a retry joins them. */
export const unsentAttachmentsAtom = Atom.make<ReadonlyArray<UnsentDraft>>([]).pipe(Atom.keepAlive);
export const draftAttachmentKeysAtom = Atom.map(draftsAtom, Object.keys);
export const draftAttachmentsAtom = Atom.family((key: string) =>
  Atom.map(draftsAtom, (drafts) => drafts[key]?.attachments ?? EMPTY),
);
// A canceled edit and its replacement can use the same key while native copies are still running.
const pendingImportsAtom = Atom.family((_key: string) => Atom.make<ReadonlyArray<symbol>>([]));

// A picker can dismiss before its files have been copied into the draft.
function trackImport<Input extends { readonly key: string }, Result>(
  run: (input: Input, isCurrent: () => boolean) => Promise<Result>,
) {
  return async (input: Input) => {
    const pending = pendingImportsAtom(input.key);
    const release = appAtomRegistry.mount(pending);
    const id = Symbol();
    appAtomRegistry.update(pending, (ids) => [...ids, id]);
    try {
      return await run(input, () => appAtomRegistry.get(pending).includes(id));
    } finally {
      appAtomRegistry.update(pending, (ids) => ids.filter((other) => other !== id));
      release();
    }
  };
}

/** Holds the draft's send until `run` settles, like an attachment import. */
export function trackDraftImport<Result>(key: string, run: () => Promise<Result>) {
  return trackImport(run)({ key });
}

export function useDraftImportsPending(key: string): boolean {
  return useAtomValue(pendingImportsAtom(key)).length > 0;
}

export function draftImportsPending(key: string): boolean {
  return appAtomRegistry.get(pendingImportsAtom(key)).length > 0;
}

const uploadStatusesAtom = Atom.make<Readonly<Record<string, AttachmentUploadStatus>>>({}).pipe(
  Atom.keepAlive,
);
const uploadStatusAtom = Atom.family((key: string) =>
  Atom.map(uploadStatusesAtom, (statuses) => statuses[key]),
);

const attachmentCommands = createAttachmentEnvironmentAtoms(connectionAtomRuntime);
const uploadKey = (environmentId: EnvironmentId, attachmentId: string) =>
  `${environmentId}:${attachmentId}`;

export function useDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return useAtomValue(draftAttachmentsAtom(key));
}

export function useAttachmentUploadStatus(
  environmentId: EnvironmentId,
  attachmentId: string,
): AttachmentUploadStatus | undefined {
  return useAtomValue(uploadStatusAtom(uploadKey(environmentId, attachmentId)));
}

type UploadConfig = Pick<ServerConfig, "environment"> | null;

/** apps/mobile's canUploadComposerAttachment: images need an upload-capable host, files its file cap. */
function canUpload(attachment: DraftAttachment, config: UploadConfig): boolean {
  const capabilities = config?.environment.capabilities;
  if (capabilities === undefined) return false;
  if (attachment.kind === "image") return true;
  return (
    capabilities.fileAttachments !== undefined &&
    attachment.sizeBytes <= capabilities.fileAttachments.maxUploadBytes
  );
}

function imageMimeType(attachment: DraftAttachment) {
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (type) => type === attachment.mimeType.toLowerCase(),
  );
  if (mimeType === undefined) throw new Error(`Unsupported image type for '${attachment.name}'.`);
  return mimeType;
}

function uploadInput(attachment: DraftAttachment) {
  const fields = { name: attachment.name, sizeBytes: attachment.sizeBytes };
  return attachment.kind === "image"
    ? { ...fields, mimeType: imageMimeType(attachment) }
    : { type: "file" as const, ...fields, mimeType: attachment.mimeType };
}

function attachmentReference(
  attachment: DraftAttachment,
  id: string,
): ChatImageAttachment | ChatFileAttachment {
  const fields = { id, name: attachment.name, sizeBytes: attachment.sizeBytes };
  return attachment.kind === "image"
    ? { type: "image", ...fields, mimeType: imageMimeType(attachment) }
    : {
        type: "file",
        ...fields,
        mimeType: attachment.mimeType,
        ...(attachment.source ? { source: attachment.source } : {}),
      };
}

const UPLOAD_STALL_CHECK_MS = 10_000;
const RETRYABLE_UPLOAD_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const isConnectionTransientError = Schema.is(ConnectionTransientError);

/** Streams the cached file to the upload URL natively; aborting the signal cancels it. */
async function transfer(
  environmentId: EnvironmentId,
  url: string,
  attachment: DraftAttachment,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
  onTransportFailure: () => void,
): Promise<void> {
  if (attachment.kind !== "image" && attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const limit =
      config?.environment.capabilities.fileAttachments?.maxUploadBytes ??
      PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    if (attachment.sizeBytes > limit) {
      throw new Error(fileAttachmentTooLargeMessage(attachment.name, limit, mNow));
    }
  }
  const id = randomUUID();
  const cancel = () => t3Platform().cancelUpload(id);
  signal.addEventListener("abort", cancel);
  // Native uploads to an origin that stopped accepting connections can hang without rejecting.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStallCheck = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      onTransportFailure();
      armStallCheck();
    }, UPLOAD_STALL_CHECK_MS);
  };
  armStallCheck();
  let status: number;
  try {
    status = await t3Platform().uploadCacheFile(
      id,
      url,
      attachment.path,
      attachment.kind === "image" ? imageMimeType(attachment) : attachment.mimeType,
      (progress) => {
        armStallCheck();
        onProgress(progress);
      },
    );
  } catch (cause) {
    if (signal.aborted) throw cause;
    onTransportFailure();
    // Native rejections carry the platform's full error dump (NSError userInfo, stack traces).
    throw new Error(
      mNow(msg`Could not upload '${{ name: attachment.name }}'. Check the connection and retry.`),
      { cause },
    );
  } finally {
    clearTimeout(stallTimer);
    signal.removeEventListener("abort", cancel);
  }
  if (status < 200 || status >= 300) {
    const detail = `Upload failed for '${attachment.name}' (${status}).`;
    throw RETRYABLE_UPLOAD_STATUSES.has(status)
      ? new ConnectionTransientError({ reason: "remote-unavailable", httpStatus: status, detail })
      : new Error(detail);
  }
}

const uploadAttachment = Effect.fn("ComposerAttachments.upload")(function* (
  request: UploadRequest,
  onProgress: (progress: number) => void,
) {
  const { environmentId, attachment } = request;
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    return yield* attachmentUploadError(new Error("This connection cannot upload attachments."));
  }
  const upload = yield* Effect.try({
    try: () => uploadInput(attachment),
    catch: attachmentUploadError,
  });
  const checkHttpOrigin = () => {
    void runAtomCommand(appAtomRegistry, attachmentCommands.checkHttpOrigin, environmentId, {
      reportFailure: false,
      reportDefect: false,
    });
  };
  const result = yield* runAttachmentUploadCycle({
    registry: appAtomRegistry,
    createUploadUrl: attachmentCommands.createUploadUrl,
    remove: attachmentCommands.remove,
    environmentId,
    upload,
    // Resolved at transfer time: a reconnect may move the base URL.
    resolveUploadUrl: (relativeUrl) => {
      const connection = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      return Option.isNone(connection)
        ? null
        : resolveAssetUrl(connection.value.httpBaseUrl, relativeUrl);
    },
    transport: (url) =>
      Effect.tryPromise({
        try: (signal) =>
          transfer(environmentId, url, attachment, signal, onProgress, checkHttpOrigin),
        catch: attachmentUploadError,
      }),
  });
  if (result.status === "uploaded") return result.attachmentId;
  if (result.attachmentId !== null) {
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentCommands.remove,
      environmentId,
      attachmentId: result.attachmentId,
    });
  }
  return yield* attachmentUploadError(
    result.error instanceof Error
      ? result.error
      : new Error(`Upload failed for '${attachment.name}'.`),
  );
});

// Draft and unsent attachments upload as soon as their environment is connected and operable,
// like apps/mobile's composer upload worker; a send joins the running upload.
const uploadRequestsAtom = Atom.make((get) => {
  const disconnected = new Set<EnvironmentId>();
  const drafts: ReadonlyArray<UnsentDraft> = [
    ...Object.values(get(draftsAtom)),
    ...get(unsentAttachmentsAtom),
  ];
  const requests = drafts.flatMap(({ environmentId, attachments }): UploadRequest[] => {
    // The session and prepared connection outlive a dropped socket (Android closes it while a
    // system picker covers the app), and an upload started before the reconnect fails to mint.
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const connected =
      config !== null &&
      get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ) &&
      Option.isSome(get(environmentSession.preparedConnectionValueAtom(environmentId)));
    if (!connected) disconnected.add(environmentId);
    return attachments
      .filter((attachment) => {
        if (!connected) return true;
        // A saved id needs no transfer. One that finished here stays held, so it still reads ready.
        const saved =
          attachment.uploadedAttachmentId !== undefined ||
          completedDraftUploads.get(attachment)?.environmentId === environmentId;
        return saved
          ? get.once(uploadStatusesAtom)[uploadKey(environmentId, attachment.id)] !== undefined
          : canUpload(attachment, config);
      })
      .map((attachment) => ({ environmentId, attachment }));
  });
  return { requests, disconnected };
}).pipe(Atom.withLabel("nitro:composer-attachment-upload-requests"));

let registry: ReturnType<typeof createRegistry> | null = null;
function createRegistry() {
  const uploads = createAttachmentUploadRegistry<UploadRequest>({
    key: (request) => uploadKey(request.environmentId, request.attachment.id),
    environmentId: (request) => request.environmentId,
    // Android's uploader waits only 10 seconds for an answer. On a slow line, several photos at
    // once take longer than that, and none of them ever counts as uploaded.
    concurrencyPerEnvironment: 1,
    address: ({ environmentId }) =>
      Option.getOrUndefined(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      )?.httpBaseUrl,
    upload: uploadAttachment,
    onUploaded: ({ environmentId, attachment }, id) =>
      Effect.suspend(() => {
        completedDraftUploads.set(attachment, { environmentId, id });
        return attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES
          ? Effect.promise(() => flushComposerDrafts(attachment))
          : Effect.void;
      }),
    onChange: (statuses) => appAtomRegistry.set(uploadStatusesAtom, statuses),
  });
  appAtomRegistry.subscribe(
    uploadRequestsAtom,
    ({ requests, disconnected }) => uploads.sync(requests, disconnected),
    { immediate: true },
  );
  return uploads;
}
function uploads() {
  registry ??= createRegistry();
  return registry;
}

export function retryAttachmentUpload(environmentId: EnvironmentId, attachmentId: string): void {
  uploads().retry(uploadKey(environmentId, attachmentId));
}

function setLiveDraft(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
) {
  uploads();
  const { [key]: _previous, ...rest } = appAtomRegistry.get(draftsAtom);
  appAtomRegistry.set(
    draftsAtom,
    attachments.length === 0 ? rest : { ...rest, [key]: { environmentId, attachments } },
  );
}

function setDraft(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
) {
  setLiveDraft(key, environmentId, attachments);
  // An unsent new chat saves its files with its picks, including imports that finish after it closed.
  const { newChat, newChatPicks } = readComposerDraft(key);
  if (newChat && newChatPicks) setNewChatTarget(newChat, { ...newChatPicks, attachments });
}

export function readDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return appAtomRegistry.get(draftsAtom)[key]?.attachments ?? EMPTY;
}

function discardDraftAttachments(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
) {
  const drafts = Object.values(appAtomRegistry.get(draftsAtom));
  for (const attachment of attachments) {
    if (drafts.some((draft) => draft.attachments.includes(attachment))) continue;
    const upload = completedDraftUploads.get(attachment);
    if (
      attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES &&
      upload?.environmentId === environmentId
    ) {
      releasePendingUploads(environmentId, [upload.id]);
    }
    if (!drafts.some((draft) => draft.attachments.some((item) => item.path === attachment.path))) {
      discardAttachmentFiles([attachment]);
    }
  }
}

export function removeDraftAttachment(key: string, environmentId: EnvironmentId, id: string): void {
  const attachments = readDraftAttachments(key);
  setDraft(
    key,
    environmentId,
    attachments.filter((attachment) => attachment.id !== id),
  );
  discardDraftAttachments(
    environmentId,
    attachments.filter((item) => item.id === id),
  );
}

export function clearDraftAttachments(key: string, environmentId: EnvironmentId): void {
  appAtomRegistry.set(pendingImportsAtom(key), []);
  const attachments = readDraftAttachments(key);
  setDraft(key, environmentId, EMPTY);
  discardDraftAttachments(environmentId, attachments);
}

// A removed environment's draft attachments and their files go with it.
clearWhenEnvironmentRemoved((environmentId) => {
  for (const [key, draft] of Object.entries(appAtomRegistry.get(draftsAtom))) {
    if (draft.environmentId === environmentId) clearDraftAttachments(key, environmentId);
  }
});

/** Moves `from`'s attachments behind `to`'s, keeping their files and uploads. */
export function moveDraftAttachments(from: string, to: string, environmentId: EnvironmentId): void {
  appAtomRegistry.set(pendingImportsAtom(from), []);
  const source = appAtomRegistry.get(draftsAtom)[from];
  if (!source) return;
  // Upload ids belong to one machine. The destination keeps the cache file but needs its own upload.
  const moved =
    source.environmentId === environmentId
      ? source.attachments
      : source.attachments.map((attachment) => ({ ...attachment }));
  setDraft(to, environmentId, [...readDraftAttachments(to), ...moved]);
  setDraft(from, source.environmentId, EMPTY);
  if (source.environmentId !== environmentId) {
    discardDraftAttachments(source.environmentId, source.attachments);
  }
}

/** Puts attachments back in the draft ahead of any picked since, e.g. after a failed send. */
export function restoreDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): void {
  const ids = new Set(attachments.map((attachment) => attachment.id));
  setDraft(key, environmentId, [
    ...attachments,
    ...readDraftAttachments(key).filter((attachment) => !ids.has(attachment.id)),
  ]);
}

/**
 * Takes `attachments` out of the draft for a send, keeping their uploads until `release`, so a
 * failed send puts them back ({@linkcode restoreDraftAttachments}) without uploading again.
 */
export function takeDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): () => void {
  const releases = attachments
    .filter((attachment) => uploads().status(uploadKey(environmentId, attachment.id)) !== undefined)
    .map((attachment) => uploads().hold({ environmentId, attachment }));
  const ids = new Set(attachments.map((attachment) => attachment.id));
  // Keep the saved files until the outbox write succeeds and resetNewChat retires the draft.
  setLiveDraft(
    key,
    environmentId,
    readDraftAttachments(key).filter((attachment) => !ids.has(attachment.id)),
  );
  // A failed send releases before it restores, so let go only once the restored draft holds them.
  return () =>
    queueMicrotask(() => {
      for (const release of releases) release();
    });
}

/** apps/mobile's composerAttachmentUploadBlockReason: a failed upload blocks send until retried. */
export function attachmentSendBlockReason(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<{ readonly id: string }>,
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
  resolve: MessageResolver = mNow,
): string | null {
  if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return resolve(
      msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
    );
  }
  return attachments.some(
    (attachment) => statuses[uploadKey(environmentId, attachment.id)]?.status === "failed",
  )
    ? resolve(msg("Retry or remove the failed attachment"))
    : null;
}

export function useAttachmentUploadStatuses() {
  return useAtomValue(uploadStatusesAtom);
}

/** One attachment's upload for a send: joins the composer's, verifying one that finished earlier. */
const uploadForSend = Effect.fn("ComposerAttachments.uploadForSend")(function* (
  request: UploadRequest,
) {
  const queue = uploads();
  const key = uploadKey(request.environmentId, request.attachment.id);
  // An upload that finished earlier can outlive the server's pending-upload sweep.
  const completed = completedDraftUploads.get(request.attachment);
  const savedId =
    request.attachment.uploadedAttachmentId ??
    (completed?.environmentId === request.environmentId ? completed.id : undefined);
  if (savedId === undefined && queue.status(key)?.status !== "ready") {
    return yield* queue.upload(request);
  }
  const uploadedId = savedId ?? (yield* queue.upload(request));
  const verification = yield* verifyPersistedAttachmentUpload({
    registry: appAtomRegistry,
    createAssetUrl: assetEnvironment.createUrl,
    environmentId: request.environmentId,
    attachmentId: uploadedId,
  });
  if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
  const { environmentId, attachment } = request;
  if (attachment.kind !== "image") {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const limit = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
    if (
      limit === undefined ||
      (verification.status === "missing" && attachment.sizeBytes > limit)
    ) {
      return yield* attachmentUploadError(
        new Error(
          limit === undefined
            ? mNow(msg("This server does not support file attachments."))
            : fileAttachmentTooLargeMessage(attachment.name, limit, mNow),
        ),
      );
    }
  }
  if (verification.status === "verified") return uploadedId;
  queue.restart(key);
  return yield* queue.upload(request);
});

/** Uploads the attachments and resolves their message references in order, or an error to show. */
export async function uploadAttachmentsForSend(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<UploadRequest["attachment"]>,
  signal?: AbortSignal,
  onUploaded?: (index: number, id: string) => Promise<void>,
): Promise<
  | {
      readonly _tag: "Ready";
      readonly references: ReadonlyArray<ChatImageAttachment | ChatFileAttachment>;
      readonly pendingAttachmentIds: ReadonlyArray<string>;
    }
  | { readonly _tag: "Failed"; readonly message: string; readonly temporary: boolean }
> {
  if (attachments.length === 0) return { _tag: "Ready", references: [], pendingAttachmentIds: [] };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const unsupported = attachments.find(
    (attachment) =>
      !canUpload(attachment, config) &&
      (config?.environment.capabilities.fileAttachments === undefined ||
        (!attachment.uploadedAttachmentId &&
          completedDraftUploads.get(attachment)?.environmentId !== environmentId)),
  );
  if (unsupported !== undefined) {
    const limit = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
    return {
      _tag: "Failed",
      temporary: false,
      message:
        unsupported.kind === "image"
          ? mNow(msg("This server does not support image uploads."))
          : limit === undefined
            ? mNow(msg("This server does not support file attachments."))
            : fileAttachmentTooLargeMessage(unsupported.name, limit, mNow),
    };
  }
  return Effect.runPromise(
    Effect.forEach(
      attachments,
      (attachment, index) =>
        uploadForSend({ environmentId, attachment }).pipe(
          Effect.tap((id) =>
            onUploaded ? Effect.promise(() => onUploaded(index, id)) : Effect.void,
          ),
          Effect.map((id) => attachmentReference(attachment, id)),
        ),
      // Joined all at once, so none is let go and starts over while the send waits for another.
      { concurrency: "unbounded" },
    ).pipe(
      Effect.match({
        onSuccess: (references) => ({
          _tag: "Ready" as const,
          references,
          pendingAttachmentIds: references
            .filter((attachment) => attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
            .map((attachment) => attachment.id),
        }),
        onFailure: (error) => ({
          _tag: "Failed" as const,
          message: error.message,
          // Only a typed transient failure: native file errors carry the filename in their text.
          temporary: isConnectionTransientError(error.cause),
        }),
      }),
    ),
    { signal },
  );
}

/** The server copies uploads on claim. Keep the retry source until it accepts the send. */
export function releasePendingUploads(environmentId: EnvironmentId, ids: ReadonlyArray<string>) {
  for (const attachmentId of ids) {
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentCommands.remove,
      environmentId,
      attachmentId,
    });
  }
}

let picker: T3UIKit | undefined;

// Native T3UIKit treats non-positive maxImageEdge as 0 on iOS and falls back to 2048 on Android;
// 1,000,000 preserves original dimensions on both without changing the native bridge.
const UNBOUNDED_IMAGE_ATTACHMENT_MAX_EDGE = 1_000_000;

function pickerOptions(selectionLimit: number, maxVideoBytes = 0) {
  const includeVideos = maxVideoBytes > 0;
  return {
    selectionLimit,
    includeVideos,
    maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    maxImageEdge: readPreferences().resizeImageAttachments
      ? IMAGE_ATTACHMENT_MAX_EDGE
      : UNBOUNDED_IMAGE_ATTACHMENT_MAX_EDGE,
    imageMimeTypes: [...PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES],
    maxVideoBytes,
    shutterLabel: includeVideos
      ? mNow(msg("Tap for a photo or hold to record video with sound"))
      : mNow(msg("Take Photo")),
    recordingLabel: mNow(msg("Recording video")),
    startVideoLabel: mNow(msg("Record video")),
    stopVideoLabel: mNow(msg("Stop recording video")),
  };
}

function draftLimitError(
  key: string,
  accepted: ReadonlyArray<DraftAttachment>,
  picked: PickedAttachment,
  kept: ReadonlyArray<ChatAttachment> = [],
) {
  const draft = [...readDraftAttachments(key), ...accepted, picked];
  return getProviderAttachmentLimitError([
    ...kept,
    ...draft.map((item) => ({ ...item, type: item.kind })),
  ]);
}

const ATTACHMENT_LIMIT_MESSAGE = msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`;

export async function addVoiceRecording(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly path: string;
  readonly driver: string | undefined;
  readonly durationMillis: number | undefined;
  readonly capabilities: object | undefined;
  readonly selectableModels: readonly SelectableAudioModel[];
  readonly decode: () => Promise<ArrayBuffer>;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly existingCount: number;
}): Promise<void> {
  if (input.signal.aborted) return;
  const limit = clampFileAttachmentUploadBytes(input.maxBytes);
  const name = m4aRecordingName(
    input.path,
    input.driver,
    input.durationMillis,
    Date.now(),
    input.capabilities,
    input.selectableModels,
  );
  const attachment = name
    ? await copyM4aRecording(input.path, name, limit)
    : await saveWavRecording(await input.decode(), limit);
  const existing = readDraftAttachments(input.key);
  if (
    input.signal.aborted ||
    existing.length + input.existingCount >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
  ) {
    await t3Platform().removeCacheFiles(attachment.path);
    if (input.signal.aborted) return;
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      message: mNow(ATTACHMENT_LIMIT_MESSAGE),
    });
  }
  setDraft(input.key, input.environmentId, [...existing, attachment]);
}

async function copyM4aRecording(
  path: string,
  name: string,
  limit: number,
): Promise<DraftAttachment> {
  picker ??= new T3UIKit();
  const [file] = (
    await picker.importAttachmentFiles([`file://${encodeURI(path)}`], pickerOptions(1))
  ).attachments;
  if (!file) {
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      message: mNow(msg("This recording couldn’t be read. Try recording again.")),
    });
  }
  if (file.sizeBytes > limit) {
    await t3Platform().removeCacheFiles(file.path);
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      message: fileAttachmentTooLargeMessage(mNow(msg("Audio")), limit, mNow),
    });
  }
  return { ...file, id: randomUUID(), kind: "file", name, mimeType: "audio/mp4" };
}

async function saveWavRecording(buffer: ArrayBuffer, limit: number): Promise<DraftAttachment> {
  const pcm = new Uint8Array(buffer);
  if (!pcm.length || pcm.length % 2) {
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      message: mNow(msg("This recording couldn’t be read. Try recording again.")),
    });
  }
  const wav = encodeSpeechWav({ s16le: pcm });
  const name = `recording-${Date.now()}.wav`;
  if (wav.byteLength > limit) {
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      message: fileAttachmentTooLargeMessage(mNow(msg("Audio")), limit, mNow),
    });
  }
  const id = randomUUID();
  const path = `composer-attachments/${id}-${name}`;
  await t3Platform().writeCacheFileBytes(path, wav.buffer);
  return {
    id,
    kind: "file",
    path,
    name,
    mimeType: "audio/wav",
    sizeBytes: wav.byteLength,
    width: 0,
    height: 0,
    thumbnailPath: "",
  };
}

/** apps/mobile's onNativePasteImages: pasted or dropped images join the draft, fitted like picks. */
export const addPastedImages = trackImport(importPastedImages);

async function importPastedImages(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly existingCount: number;
    readonly fileURLs: ReadonlyArray<string>;
    readonly keptAttachments?: ReadonlyArray<ChatAttachment>;
    readonly providerFailed: boolean;
    readonly onFailure: () => void;
  },
  isCurrent: () => boolean,
): Promise<void> {
  const title = mNow(msg("Could not paste images"));
  const fail = (message: string) => {
    // Cancel the held send before trackImport releases the draft.
    input.onFailure();
    void showAlert(title, message);
  };
  const unreadable = msg("Some images could not be read.");
  if (input.fileURLs.length === 0) return fail(mNow(unreadable));
  const draftLimit = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  const remaining = draftLimit - readDraftAttachments(input.key).length;
  if (remaining <= 0) return fail(mNow(ATTACHMENT_LIMIT_MESSAGE));
  const files = input.fileURLs.slice(0, remaining);
  let result: Awaited<ReturnType<T3UIKit["importAttachmentFiles"]>>;
  try {
    picker ??= new T3UIKit();
    result = await picker.importAttachmentFiles(files, pickerOptions(remaining));
  } catch {
    if (isCurrent()) fail(mNow(msg("Try again.")));
    return;
  }
  if (!isCurrent()) return discardAttachmentFiles(result.attachments);
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  const problems: string[] = [];
  if (input.fileURLs.length > remaining) problems.push(mNow(ATTACHMENT_LIMIT_MESSAGE));
  if (
    input.providerFailed ||
    result.failedNames.length > 0 ||
    result.attachments.length < files.length
  ) {
    problems.push(mNow(unreadable));
  }
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" ? "image" : "file";
    const problem =
      kind === "image" && picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
        ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
        : draftLimitError(input.key, accepted, picked, input.keptAttachments);
    if (problem) {
      rejected.push(picked);
      if (!problems.includes(problem)) problems.push(problem);
      continue;
    }
    accepted.push({ ...picked, kind, id: randomUUID() });
  }
  const current = readDraftAttachments(input.key);
  const available = Math.max(0, draftLimit - current.length);
  const kept = accepted.slice(0, available);
  if (accepted.length > available) {
    rejected.push(...accepted.slice(available));
    const limitProblem = mNow(ATTACHMENT_LIMIT_MESSAGE);
    if (!problems.includes(limitProblem)) problems.push(limitProblem);
  }
  discardAttachmentFiles(rejected);
  if (kept.length > 0) {
    setDraft(input.key, input.environmentId, [...current, ...kept]);
  }
  if (problems.length > 0) fail(problems.join("\n\n"));
}

/**
 * apps/mobile's onNativePasteText: a paste too long for the draft becomes a `pasted-text.txt`
 * attachment. Resolves false when the server cannot take it as a file, so the caller can insert it.
 */
export const addPastedTextAttachment = trackImport(importPastedText);

async function importPastedText(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly text: string;
    /** A queued message being edited keeps its attachments outside the draft. */
    readonly existingAttachmentNames?: ReadonlyArray<string>;
  },
  isCurrent: () => boolean,
): Promise<boolean> {
  const title = mNow(msg("Could not attach pasted text"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  if (maxUploadBytes === undefined) return false;
  const existing = readDraftAttachments(input.key);
  const draftLimit =
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS - (input.existingAttachmentNames?.length ?? 0);
  if (existing.length >= draftLimit) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return true;
  }
  const name = nextPastedTextFileName([
    ...(input.existingAttachmentNames ?? []),
    ...existing.map((attachment) => attachment.name),
  ]);
  const sizeBytes = new TextEncoder().encode(input.text).byteLength;
  const limit = clampFileAttachmentUploadBytes(maxUploadBytes);
  if (sizeBytes > limit) {
    void showAlert(title, fileAttachmentTooLargeMessage(name, limit, mNow));
    return true;
  }
  const id = randomUUID();
  const path = `composer-attachments/${id}-${name}`;
  try {
    await t3Platform().writeCacheFile(path, input.text);
  } catch {
    if (isCurrent()) void showAlert(title, mNow(msg("Try again.")));
    return true;
  }
  const current = readDraftAttachments(input.key);
  if (!isCurrent() || current.length >= draftLimit) {
    void t3Platform()
      .removeCacheFiles(path)
      .catch(() => undefined);
    if (isCurrent()) void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return true;
  }
  setDraft(input.key, input.environmentId, [
    ...current,
    {
      id,
      kind: "file",
      path,
      name,
      mimeType: "text/plain;charset=utf-8",
      sizeBytes,
      width: 0,
      height: 0,
      thumbnailPath: "",
      source: { _tag: "pasted-text" },
    },
  ]);
  return true;
}

/** apps/mobile's draft attachment preview: Quick Look over the draft's files, from `id`. */
export function previewDraftAttachments(
  attachments: ReadonlyArray<DraftAttachment>,
  id: string,
): void {
  picker ??= new T3UIKit();
  picker.previewCacheFiles(
    attachments.map((attachment) => attachment.path),
    attachments.map((attachment) =>
      voiceMessageDuration(attachment) === null ? attachment.name : mNow(msg("Audio")),
    ),
    Math.max(
      0,
      attachments.findIndex((attachment) => attachment.id === id),
    ),
  );
}

/**
 * apps/mobile's Photo Library and Choose Files: picks into the draft up to the per-message cap,
 * alerting what could not be attached.
 */
export const pickDraftAttachments = trackImport(importPickedAttachments);

async function importPickedAttachments(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly source: "media" | "camera" | "files";
    readonly keptAttachments?: ReadonlyArray<ChatAttachment>;
    readonly readExistingCount: () => number;
  },
  isCurrent: () => boolean,
): Promise<void> {
  const { key, environmentId, source } = input;
  const title =
    source === "files"
      ? mNow(msg("Could not attach file"))
      : mNow(msg("Could not attach photo or video"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  if (source === "files" && maxUploadBytes === undefined) {
    void showAlert(title, mNow(msg("This server does not support file attachments.")));
    return;
  }
  const draftSlots = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(key).length;
  const remaining = draftSlots - input.readExistingCount();
  if (remaining <= 0) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return;
  }
  picker ??= new T3UIKit();
  // Android truncates document URIs before size validation. Keep the draft's import limit so
  // an oversized file doesn't hide a later valid pick.
  const options = pickerOptions(source === "files" ? draftSlots : remaining, maxUploadBytes ?? 0);
  let result: Awaited<ReturnType<T3UIKit["pickMedia"]>>;
  try {
    result =
      source === "media"
        ? await picker.pickMedia(options)
        : source === "camera"
          ? await picker.takePhoto(options)
          : await picker.pickDocuments(options);
  } catch (error) {
    if (!isCurrent()) return;
    if (source === "camera") return showCameraError(title, error);
    void showAlert(
      title,
      source === "media"
        ? mNow(msg("Could not open the photo library."))
        : mNow(msg("Could not open the file picker.")),
    );
    return;
  }
  if (!isCurrent()) return discardAttachmentFiles(result.attachments);
  const current = readDraftAttachments(key);
  const available = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - current.length - input.readExistingCount();
  // The route can change while the picker is open.
  const fileLimit =
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .fileAttachments?.maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  const problems = result.failedNames.map((name) => mNow(msg`Could not read '${{ name }}'.`));
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= available
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : kind === "video" && !options.includeVideos
          ? mNow(msg("Video attachments are unavailable here."))
          : kind === "image" && picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
            : kind !== "image" && picked.sizeBytes > fileLimit
              ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
              : (draftLimitError(key, accepted, picked, input.keptAttachments) ?? null);
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!problems.includes(problem)) problems.push(problem);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(key, environmentId, [...current, ...accepted]);
  }
  if (problems.length > 0) void showAlert(title, problems.join("\n\n"));
}

/**
 * Imports files shared from another app (iOS Share Extension or Android Share Intent) into a
 * composer draft, enforcing per-message count and server file-size caps.
 */
export const addSharedAttachmentFiles = trackImport(importSharedAttachments);

async function importSharedAttachments(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly fileURLs: ReadonlyArray<string>;
  },
  isCurrent: () => boolean,
): Promise<{ readonly addedCount: number; readonly warnings: ReadonlyArray<string> }> {
  if (input.fileURLs.length === 0) return { addedCount: 0, warnings: [] };
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(input.key).length;
  if (remaining <= 0) {
    return { addedCount: 0, warnings: [mNow(ATTACHMENT_LIMIT_MESSAGE)] };
  }
  const configAtom = serverEnvironment.configValueAtom(input.environmentId);
  const warnings: string[] = [];
  if (input.fileURLs.length > remaining) {
    warnings.push(mNow(ATTACHMENT_LIMIT_MESSAGE));
  }
  picker ??= new T3UIKit();
  let result: Awaited<ReturnType<T3UIKit["importAttachmentFiles"]>>;
  try {
    result = await picker.importAttachmentFiles(
      input.fileURLs.slice(0, remaining),
      pickerOptions(
        remaining,
        appAtomRegistry.get(configAtom)?.environment.capabilities.fileAttachments?.maxUploadBytes ??
          PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      ),
    );
  } catch {
    if (!isCurrent()) return { addedCount: 0, warnings: [] };
    return {
      addedCount: 0,
      warnings: [...warnings, mNow(msg("Could not import shared content."))],
    };
  }
  if (!isCurrent()) {
    discardAttachmentFiles(result.attachments);
    return { addedCount: 0, warnings: [] };
  }
  const config = appAtomRegistry.get(configAtom);
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const fileLimit = maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  for (const failed of result.failedNames) {
    warnings.push(mNow(msg`Could not read '${{ name: failed }}'.`));
  }
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= remaining
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : picked.sizeBytes <= 0
          ? mNow(msg`'${{ name: picked.name }}' is empty or could not be read.`)
          : kind === "image" && picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
            : kind !== "image" && config !== null && maxUploadBytes === undefined
              ? mNow(
                  msg`'${{ name: picked.name }}' was skipped because this server does not support files.`,
                )
              : kind !== "image" && picked.sizeBytes > fileLimit
                ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
                : (draftLimitError(input.key, accepted, picked) ?? null);
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!warnings.includes(problem)) warnings.push(problem);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(input.key, input.environmentId, [...readDraftAttachments(input.key), ...accepted]);
  }
  return { addedCount: accepted.length, warnings };
}
