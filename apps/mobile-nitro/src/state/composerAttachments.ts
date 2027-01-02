import { useAtomValue } from "@effect/atom-react";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  errorDisplayMessage,
  resolveMarkedText,
  translatableDetail,
  translatableError,
} from "@t3tools/client-runtime/errors";
import { decodeUndeclaredUtf8Html } from "@t3tools/client-runtime/file-preview";
import { IMAGE_ATTACHMENT_MAX_EDGE } from "@t3tools/client-runtime/image-attachment-size";
import {
  ATTACHMENT_UPLOADS_PER_ENVIRONMENT,
  attachmentUploadAdvice,
  attachmentUploadError,
  type AttachmentUploadStatus,
  createAttachmentUploadRegistry,
} from "@t3tools/client-runtime/state/attachment-uploads";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  clampFileAttachmentUploadBytes,
  createAttachmentEnvironmentAtoms,
  deletePendingAttachmentUpload,
  endAttachmentAddition,
  fileAttachmentTooLargeMessage,
  insertInAddedOrder,
  runAttachmentUploadCycle,
  serverFileAttachmentLimit,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import {
  encodeSpeechWav,
  m4aRecordingName,
  type SelectableAudioModel,
  voiceMessageDuration,
} from "@t3tools/shared/speech";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatFileAttachment,
  type ChatImageAttachment,
  type PastedTextAttachmentSource,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
} from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { T3UIKit, type PickedAttachment } from "app-t3uikit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { type MessageResolver, m as mNow } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { showAlert, showCameraError } from "../ui/uikit.ts";
import { discardAttachmentFiles } from "./attachmentCache.ts";
import { assetEnvironment } from "./assets.ts";
import { readComposerDraft, setComposerDraftFiles, setNewChatTarget } from "./composerDrafts.ts";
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
  readonly attachment: DraftAttachment;
};

const EMPTY: ReadonlyArray<DraftAttachment> = [];
const draftsAtom = Atom.make<Readonly<Record<string, Draft>>>({}).pipe(Atom.keepAlive);
/** The outbox's unsent chats. Their uploads are held like a draft's, so a retry joins them. */
export const unsentAttachmentsAtom = Atom.make<ReadonlyArray<Draft>>([]).pipe(Atom.keepAlive);
export const draftAttachmentKeysAtom = Atom.map(draftsAtom, Object.keys);
export const draftAttachmentsAtom = Atom.family((key: string) =>
  Atom.map(draftsAtom, (drafts) => drafts[key]?.attachments ?? EMPTY),
);
interface PendingImport {
  readonly id: symbol;
  readonly key: string;
  /** Set once the import moved to another draft. */
  readonly movedTo?: EnvironmentId;
  /** What it brings in; "other" work edits the draft it started in and never leaves it. */
  readonly kind: "paste" | "pick" | "other";
}
// A canceled edit and its replacement can use the same key while native copies are still running.
const pendingImportsAtom = Atom.make<ReadonlyArray<PendingImport>>([]).pipe(Atom.keepAlive);
/** Drafts with files still being imported, which hold nothing yet but follow a moved thread. */
export const attachmentImportKeysAtom = Atom.map(pendingImportsAtom, (imports) =>
  imports.flatMap(({ key, kind }) => (kind === "other" ? [] : [key])),
);
const draftImportsPendingAtom = Atom.family((key: string) =>
  Atom.map(pendingImportsAtom, (imports) => imports.some((pending) => pending.key === key)),
);

/** The draft an import's result belongs in now; null once that draft was discarded. */
interface ImportTarget<Input extends { readonly environmentId?: EnvironmentId }> {
  readonly key: string;
  readonly environmentId: Input["environmentId"] | EnvironmentId;
  /** Limits that counted a queued message's own attachments no longer apply. */
  readonly moved: boolean;
}

// A picker can dismiss before its files have been copied into the draft.
function trackImport<
  Input extends { readonly key: string; readonly environmentId?: EnvironmentId },
  Result,
>(
  kind: PendingImport["kind"],
  run: (
    input: Input,
    readTarget: () => ImportTarget<Input> | null,
    addition: AttachmentAddition,
  ) => Promise<Result>,
) {
  return async (input: Input) => {
    const id = Symbol();
    // What joins a draft while this import runs was added after it, so it goes behind it.
    const addition = beginAttachmentAddition();
    appAtomRegistry.update(pendingImportsAtom, (imports) => [
      ...imports,
      { id, key: input.key, kind },
    ]);
    try {
      return await run(
        input,
        () => {
          const pending = appAtomRegistry.get(pendingImportsAtom).find((other) => other.id === id);
          return pending === undefined
            ? null
            : {
                key: pending.key,
                environmentId: pending.movedTo ?? input.environmentId,
                moved: pending.movedTo !== undefined,
              };
        },
        addition,
      );
    } finally {
      endAttachmentAddition(addition);
      appAtomRegistry.update(pendingImportsAtom, (imports) =>
        imports.filter((other) => other.id !== id),
      );
    }
  };
}

function cancelDraftImports(key: string): void {
  appAtomRegistry.update(pendingImportsAtom, (imports) =>
    imports.filter((pending) => pending.key !== key),
  );
}

/** Sends attachments still being imported into `from` to `to`, and cancels its other work. */
export function moveDraftImports(from: string, to: string, environmentId: EnvironmentId): void {
  appAtomRegistry.update(pendingImportsAtom, (imports) =>
    imports.flatMap((pending) =>
      pending.key !== from
        ? [pending]
        : pending.kind === "other"
          ? []
          : [{ ...pending, key: to, movedTo: environmentId }],
    ),
  );
}

/** Holds the draft's send until `run` settles, like an attachment import. */
export function trackDraftImport<Result>(key: string, run: () => Promise<Result>) {
  return trackImport("other", run)({ key });
}

export function useDraftImportsPending(key: string): boolean {
  return useAtomValue(draftImportsPendingAtom(key));
}

export function draftImportsPending(key: string): boolean {
  return appAtomRegistry.get(draftImportsPendingAtom(key));
}

/** Unlike a pick, which may still be an open picker with nothing chosen, a paste is content. */
export function draftPastePending(key: string): boolean {
  return appAtomRegistry
    .get(pendingImportsAtom)
    .some((pending) => pending.key === key && pending.kind === "paste");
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
    attachment.sizeBytes <=
      clampFileAttachmentUploadBytes(capabilities.fileAttachments.maxUploadBytes)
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
  url: string,
  attachment: DraftAttachment,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
  onTransportFailure: () => void,
): Promise<void> {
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
    throw Object.assign(
      translatableError(
        msg`Could not upload '${{ name: attachment.name }}'. Check the connection and retry.`,
      ),
      { cause },
    );
  } finally {
    clearTimeout(stallTimer);
    signal.removeEventListener("abort", cancel);
  }
  if (status < 200 || status >= 300) {
    const detail =
      attachmentUploadAdvice(status) ??
      msg`Upload failed for '${{ name: attachment.name }}' (${{ status: String(status) }}).`;
    throw RETRYABLE_UPLOAD_STATUSES.has(status)
      ? new ConnectionTransientError({
          reason: "remote-unavailable",
          httpStatus: status,
          ...translatableDetail(detail),
        })
      : translatableError(detail);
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
        try: (signal) => transfer(url, attachment, signal, onProgress, checkHttpOrigin),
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
  const drafts = [...Object.values(get(draftsAtom)), ...get(unsentAttachmentsAtom)];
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
      .filter((attachment) => !connected || canUpload(attachment, config))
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
    concurrencyPerEnvironment: Platform.OS === "ios" ? ATTACHMENT_UPLOADS_PER_ENVIRONMENT : 1,
    address: ({ environmentId }) =>
      Option.getOrUndefined(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      )?.httpBaseUrl,
    upload: uploadAttachment,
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
  else
    setComposerDraftFiles(key, environmentId, [...(sendingFiles.get(key) ?? []), ...attachments]);
}

/** A thread's files on their way out. Its saved draft names them until the send settles. */
const sendingFiles = new Map<string, ReadonlyArray<DraftAttachment>>();

export function readDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return appAtomRegistry.get(draftsAtom)[key]?.attachments ?? EMPTY;
}

export function removeDraftAttachment(key: string, environmentId: EnvironmentId, id: string): void {
  const attachments = readDraftAttachments(key);
  setDraft(
    key,
    environmentId,
    attachments.filter((attachment) => attachment.id !== id),
  );
  discardAttachmentFiles(attachments.filter((attachment) => attachment.id === id));
}

export function clearDraftAttachments(key: string, environmentId: EnvironmentId): void {
  cancelDraftImports(key);
  const attachments = readDraftAttachments(key);
  setDraft(key, environmentId, EMPTY);
  discardAttachmentFiles(attachments);
}

// A removed environment's draft attachments and their files go with it.
clearWhenEnvironmentRemoved((environmentId) => {
  for (const [key, draft] of Object.entries(appAtomRegistry.get(draftsAtom))) {
    if (draft.environmentId === environmentId) clearDraftAttachments(key, environmentId);
  }
});

/** Moves `from`'s attachments, and those still being imported, behind `to`'s, keeping their files and uploads. */
export function moveDraftAttachments(from: string, to: string, environmentId: EnvironmentId): void {
  moveDraftImports(from, to, environmentId);
  const attachments = readDraftAttachments(from);
  if (attachments.length === 0) return;
  setDraft(to, environmentId, [...readDraftAttachments(to), ...attachments]);
  setDraft(from, environmentId, EMPTY);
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
  const releases = attachments.map((attachment) => uploads().hold({ environmentId, attachment }));
  const ids = new Set(attachments.map((attachment) => attachment.id));
  const sending = [...(sendingFiles.get(key) ?? []), ...attachments];
  if (attachments.length > 0) sendingFiles.set(key, sending);
  // Keep the saved files until the outbox write succeeds and resetNewChat retires the draft.
  setLiveDraft(
    key,
    environmentId,
    readDraftAttachments(key).filter((attachment) => !ids.has(attachment.id)),
  );
  // A failed send releases before it restores, so let go only once the restored draft holds them.
  return () => {
    // A thread's saved draft named them until the send settled, so a kill mid-send keeps them.
    const left = (sendingFiles.get(key) ?? []).filter((attachment) => !ids.has(attachment.id));
    if (left.length > 0) sendingFiles.set(key, left);
    else sendingFiles.delete(key);
    if (!readComposerDraft(key).newChat) {
      setComposerDraftFiles(key, environmentId, [...left, ...readDraftAttachments(key)]);
    }
    queueMicrotask(() => {
      for (const release of releases) release();
    });
  };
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
  for (const attachment of attachments) {
    const status = statuses[uploadKey(environmentId, attachment.id)];
    if (status?.status === "failed") {
      return resolveMarkedText(
        status.i18nMessage ?? [msg("Retry or remove the failed attachment")],
        resolve,
      );
    }
  }
  return null;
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
  const finishedEarlier = queue.status(key)?.status === "ready";
  const uploadedId = yield* queue.upload(request);
  if (!finishedEarlier) return uploadedId;
  const verification = yield* verifyPersistedAttachmentUpload({
    registry: appAtomRegistry,
    createAssetUrl: assetEnvironment.createUrl,
    environmentId: request.environmentId,
    attachmentId: uploadedId,
  });
  if (verification.status === "verified") return uploadedId;
  if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
  queue.restart(key);
  return yield* queue.upload(request);
});

/** Uploads the attachments and resolves their message references in order, or an error to show. */
export async function uploadAttachmentsForSend(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
  signal?: AbortSignal,
): Promise<
  | {
      readonly _tag: "Ready";
      readonly references: ReadonlyArray<ChatImageAttachment | ChatFileAttachment>;
    }
  | { readonly _tag: "Failed"; readonly message: string; readonly temporary: boolean }
> {
  if (attachments.length === 0) return { _tag: "Ready", references: [] };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const unsupported = attachments.find((attachment) => !canUpload(attachment, config));
  if (unsupported !== undefined) {
    return {
      _tag: "Failed",
      temporary: false,
      message:
        unsupported.kind === "image"
          ? mNow(msg("This server does not support image uploads."))
          : mNow(msg("This server does not support file attachments.")),
    };
  }
  return Effect.runPromise(
    Effect.forEach(
      attachments,
      (attachment) =>
        uploadForSend({ environmentId, attachment }).pipe(
          Effect.map((id) => attachmentReference(attachment, id)),
        ),
      // Joined all at once, so none is let go and starts over while the send waits for another.
      { concurrency: "unbounded" },
    ).pipe(
      Effect.match({
        onSuccess: (references) => ({ _tag: "Ready" as const, references }),
        onFailure: (error) => ({
          _tag: "Failed" as const,
          message: errorDisplayMessage(error, mNow) ?? error.message,
          // Only a typed transient failure: native file errors carry the filename in their text.
          temporary: isConnectionTransientError(error.cause),
        }),
      }),
    ),
    { signal },
  );
}

let picker: T3UIKit | undefined;

// Native T3UIKit treats non-positive maxImageEdge as 0 on iOS and falls back to 2048 on Android;
// 1,000,000 preserves original dimensions on both without changing the native bridge.
const UNBOUNDED_IMAGE_ATTACHMENT_MAX_EDGE = 1_000_000;

/** Opens the document picker for one file and reads it as text; null when cancelled. */
export async function pickTextFile(
  maxBytes: number,
  tooLarge: string,
): Promise<{ readonly name: string; readonly text: string } | null> {
  picker ??= new T3UIKit();
  const { attachments, failedNames } = await picker.pickDocuments(pickerOptions(1));
  try {
    const [file] = attachments;
    if (file === undefined) {
      if (failedNames.length === 0) return null;
      throw new Error(mNow(msg`Could not read '${{ name: failedNames[0] ?? "" }}'.`));
    }
    if (file.sizeBytes > maxBytes) throw new Error(tooLarge);
    // Not readCacheFile: it unpacks compressed files, which can be far larger than `maxBytes`.
    const bytes = await t3Platform().readCacheFileBytes(file.path);
    return { name: file.name, text: new TextDecoder().decode(new Uint8Array(bytes)) };
  } finally {
    discardAttachmentFiles(attachments);
  }
}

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

function readFileLimit(environmentId: EnvironmentId): number | null {
  return serverFileAttachmentLimit(
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
  );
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
  // The recording has ended: what joins the draft while it is saved goes behind it.
  const addition = beginAttachmentAddition();
  try {
    await saveVoiceRecording(input, addition);
  } finally {
    endAttachmentAddition(addition);
  }
}

async function saveVoiceRecording(
  input: Parameters<typeof addVoiceRecording>[0],
  addition: AttachmentAddition,
): Promise<void> {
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
  setDraft(input.key, input.environmentId, insertInAddedOrder(existing, [attachment], addition));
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

/** Null when the file cannot be read. */
async function contentDigest(path: string): Promise<string | null> {
  try {
    const bytes = await t3Platform().readCacheFileBytes(path);
    return new Uint8Array(t3Platform().digest("SHA-256", bytes)).join();
  } catch {
    return null;
  }
}

let comparing: Promise<unknown> = Promise.resolve();

/**
 * {@link dropDuplicates}, one import at a time. The caller adds the result to the draft as soon as
 * its await returns, which is before the next import's turn, so that one is compared with it too.
 */
function withoutDuplicates(
  readTarget: () => { readonly key: string } | null,
  picked: ReadonlyArray<PickedAttachment>,
): Promise<ReadonlyArray<PickedAttachment>> {
  const result = comparing.then(() => dropDuplicates(readTarget()?.key, picked));
  comparing = result.catch(() => undefined);
  return result;
}

/**
 * Drops the files already in the draft or earlier in `picked`. A different photo or an edited file
 * can share the name, type and size, so the bytes decide. They are read only when those match
 * and the file is within the size limit, which the caller applies later: a pick can be gigabytes.
 * An image's name is not compared, because native code names each pasted one anew.
 */
async function dropDuplicates(
  key: string | undefined,
  picked: ReadonlyArray<PickedAttachment>,
): Promise<ReadonlyArray<PickedAttachment>> {
  const draft = key === undefined ? EMPTY : readDraftAttachments(key);
  const unique: PickedAttachment[] = [];
  const duplicates: PickedAttachment[] = [];
  for (const file of picked) {
    const alike = [...draft, ...unique].filter(
      (other) =>
        file.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES &&
        (file.kind === "image" || other.name === file.name) &&
        other.mimeType === file.mimeType &&
        other.sizeBytes === file.sizeBytes,
    );
    // A file that cannot be compared stays: an extra one can be removed.
    const digest = alike.length > 0 ? await contentDigest(file.path) : null;
    let duplicate = false;
    for (const other of digest === null ? [] : alike) {
      duplicate ||= (await contentDigest(other.path)) === digest;
    }
    (duplicate ? duplicates : unique).push(file);
  }
  discardAttachmentFiles(duplicates);
  return unique;
}

const STAGED_PASTED_FILE_NAME = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}-(.+)$/is;

/** The iOS editor stages a pasted document as `<uuid>-<name>` and a pasted image as `pasted-<uuid>.<extension>`. */
function pastedFileName(stagedName: string): string | null {
  return STAGED_PASTED_FILE_NAME.exec(stagedName)?.[1] ?? null;
}

/**
 * apps/mobile's onNativePasteImages: pasted or dropped images join the draft, fitted like picks,
 * and documents pasted from other iOS apps join it as files.
 */
export const addPastedImages = trackImport("paste", importPastedImages);

async function importPastedImages(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly existingCount: number;
    readonly fileURLs: ReadonlyArray<string>;
    readonly providerFailed: boolean;
    readonly onFailure: () => void;
  },
  readTarget: () => ImportTarget<typeof input> | null,
  addition: AttachmentAddition,
): Promise<void> {
  const pastesFiles = input.fileURLs.some(
    (url) => pastedFileName(url.slice(url.lastIndexOf("/") + 1)) !== null,
  );
  const title = pastesFiles
    ? mNow(msg("Could not attach file"))
    : mNow(msg("Could not paste images"));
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
  // All of them, as a repeat takes no place; the draft's limit applies once those are out.
  const files = input.fileURLs.slice(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  let result: Awaited<ReturnType<T3UIKit["importAttachmentFiles"]>>;
  try {
    picker ??= new T3UIKit();
    result = await picker.importAttachmentFiles(files, pickerOptions(files.length));
  } catch {
    if (readTarget()) fail(mNow(msg("Try again.")));
    return;
  }
  const attachments = await withoutDuplicates(
    readTarget,
    result.attachments.map((file) => ({ ...file, name: pastedFileName(file.name) ?? file.name })),
  );
  const target = readTarget();
  if (target === null) return discardAttachmentFiles(attachments);
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  const problems: string[] = [];
  if (input.fileURLs.length > files.length) problems.push(mNow(ATTACHMENT_LIMIT_MESSAGE));
  const failedFiles = result.failedNames.flatMap((name) => pastedFileName(name) ?? []);
  if (
    input.providerFailed ||
    result.failedNames.length > failedFiles.length ||
    result.attachments.length + failedFiles.length < files.length
  ) {
    problems.push(mNow(unreadable));
  }
  for (const name of failedFiles) problems.push(mNow(msg`Could not read '${{ name }}'.`));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(target.environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  for (const picked of attachments) {
    const kind = picked.kind === "image" ? "image" : "file";
    const limit =
      kind === "image"
        ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
        : clampFileAttachmentUploadBytes(maxUploadBytes ?? 0);
    const problem =
      kind === "file" && maxUploadBytes === undefined
        ? mNow(msg("This server does not support file attachments."))
        : picked.sizeBytes > limit
          ? fileAttachmentTooLargeMessage(picked.name, limit, mNow)
          : null;
    if (problem !== null) {
      rejected.push(picked);
      if (!problems.includes(problem)) problems.push(problem);
      continue;
    }
    accepted.push({ ...picked, kind, id: randomUUID() });
  }
  const current = readDraftAttachments(target.key);
  const limit = target.moved ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS : draftLimit;
  const available = Math.max(0, limit - current.length);
  const kept = accepted.slice(0, available);
  if (accepted.length > available) {
    rejected.push(...accepted.slice(available));
    const limitProblem = mNow(ATTACHMENT_LIMIT_MESSAGE);
    if (!problems.includes(limitProblem)) problems.push(limitProblem);
  }
  discardAttachmentFiles(rejected);
  if (kept.length > 0) {
    setDraft(target.key, target.environmentId, insertInAddedOrder(current, kept, addition));
  }
  if (problems.length > 0) fail(problems.join("\n\n"));
}

/**
 * apps/mobile's onNativePasteText: a paste too long for the draft becomes a `pasted-text.txt`
 * attachment. Resolves false when the server cannot take it as a file, so the caller can insert it.
 */
export const addPastedTextAttachment = trackImport("paste", importPastedText);

async function importPastedText(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly text: string;
    /** A queued message being edited keeps its attachments outside the draft. */
    readonly existingAttachmentNames?: ReadonlyArray<string>;
  },
  readTarget: () => ImportTarget<typeof input> | null,
  addition: AttachmentAddition,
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
    if (readTarget()) void showAlert(title, mNow(msg("Try again.")));
    return true;
  }
  const target = readTarget();
  const current = target === null ? EMPTY : readDraftAttachments(target.key);
  if (
    target === null ||
    current.length >= (target.moved ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS : draftLimit)
  ) {
    void t3Platform()
      .removeCacheFiles(path)
      .catch(() => undefined);
    if (target) void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return true;
  }
  const targetLimit = readFileLimit(target.environmentId);
  if (targetLimit === null || sizeBytes > targetLimit) {
    void t3Platform()
      .removeCacheFiles(path)
      .catch(() => undefined);
    void showAlert(
      title,
      targetLimit === null
        ? mNow(msg("This server does not support file attachments."))
        : fileAttachmentTooLargeMessage(name, targetLimit, mNow),
    );
    return true;
  }
  const pasted: DraftAttachment = {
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
  };
  setDraft(target.key, target.environmentId, insertInAddedOrder(current, [pasted], addition));
  return true;
}

const HTML_PREVIEW_COPIES = "attachment-previews/draft-html";

/** Quick Look reads undeclared UTF-8 HTML as Windows-1252 unless it starts with a byte order mark. */
async function draftPreviewPaths(
  attachments: ReadonlyArray<DraftAttachment>,
): Promise<Array<string>> {
  const isHtml = (attachment: DraftAttachment) => filePreviewKind(attachment) === "html";
  if (Platform.OS !== "ios" || !attachments.some(isHtml)) {
    return attachments.map((attachment) => attachment.path);
  }
  // Quick Look reports no dismissal, so the copies stay until the next HTML preview.
  await t3Platform()
    .removeCacheFiles(HTML_PREVIEW_COPIES)
    .catch(() => undefined);
  return Promise.all(
    attachments.map(async (attachment) => {
      if (!isHtml(attachment)) return attachment.path;
      try {
        const bytes = await t3Platform().readCacheFileBytes(attachment.path);
        const html = decodeUndeclaredUtf8Html(bytes);
        if (html === null) return attachment.path;
        const copy = `${HTML_PREVIEW_COPIES}/${attachment.id}.html`;
        await t3Platform().writeCacheFile(copy, `\uFEFF${html}`);
        return copy;
      } catch {
        return attachment.path;
      }
    }),
  );
}

/** apps/mobile's draft attachment preview: Quick Look over the draft's files, from `id`. */
export async function previewDraftAttachments(
  attachments: ReadonlyArray<DraftAttachment>,
  id: string,
): Promise<void> {
  const paths = await draftPreviewPaths(attachments);
  picker ??= new T3UIKit();
  picker.previewCacheFiles(
    paths,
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
export const pickDraftAttachments = trackImport("pick", importPickedAttachments);

async function importPickedAttachments(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly source: "media" | "camera" | "files";
    readonly readExistingCount: () => number;
  },
  readTarget: () => ImportTarget<typeof input> | null,
  addition: AttachmentAddition,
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
  const remaining =
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS -
    readDraftAttachments(key).length -
    input.readExistingCount();
  if (remaining <= 0) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return;
  }
  picker ??= new T3UIKit();
  // Android truncates document URIs at this size, and the draft may move to a server that takes
  // more, so only a camera recording stops at this server's limit. Files are not cut to the free
  // places, so an oversized file or a repeat doesn't hide a later valid pick.
  const options = pickerOptions(
    source === "files" ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS : remaining,
    maxUploadBytes === undefined
      ? 0
      : source === "camera"
        ? clampFileAttachmentUploadBytes(maxUploadBytes)
        : PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  let result: Awaited<ReturnType<T3UIKit["pickMedia"]>>;
  try {
    result =
      source === "media"
        ? await picker.pickMedia(options)
        : source === "camera"
          ? await picker.takePhoto(options)
          : await picker.pickDocuments(options);
  } catch (error) {
    if (!readTarget()) return;
    if (source === "camera") return showCameraError(title, error);
    void showAlert(
      title,
      source === "media"
        ? mNow(msg("Could not open the photo library."))
        : mNow(msg("Could not open the file picker.")),
    );
    return;
  }
  const attachments = await withoutDuplicates(readTarget, result.attachments);
  const target = readTarget();
  if (target === null) return discardAttachmentFiles(attachments);
  const current = readDraftAttachments(target.key);
  const available =
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS -
    current.length -
    (target.moved ? 0 : input.readExistingCount());
  const fileLimit = readFileLimit(target.environmentId);
  const problems = result.failedNames.map((name) => mNow(msg`Could not read '${{ name }}'.`));
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= available
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : kind === "video" && (!options.includeVideos || fileLimit === null)
          ? mNow(msg("Video attachments are unavailable here."))
          : kind === "image"
            ? picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
              ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
              : null
            : fileLimit === null
              ? mNow(msg("This server does not support file attachments."))
              : picked.sizeBytes > fileLimit
                ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
                : null;
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!problems.includes(problem)) problems.push(problem);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(target.key, target.environmentId, insertInAddedOrder(current, accepted, addition));
  }
  if (problems.length > 0) void showAlert(title, problems.join("\n\n"));
}

/**
 * Imports files shared from another app (iOS Share Extension or Android Share Intent) into a
 * composer draft, enforcing per-message count and server file-size caps.
 */
export const addSharedAttachmentFiles = trackImport("paste", importSharedAttachments);

async function importSharedAttachments(
  input: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly fileURLs: ReadonlyArray<string>;
  },
  readTarget: () => ImportTarget<typeof input> | null,
  addition: AttachmentAddition,
): Promise<{ readonly addedCount: number; readonly warnings: ReadonlyArray<string> }> {
  if (input.fileURLs.length === 0) return { addedCount: 0, warnings: [] };
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(input.key).length;
  if (remaining <= 0) {
    return { addedCount: 0, warnings: [mNow(ATTACHMENT_LIMIT_MESSAGE)] };
  }
  const warnings: string[] = [];
  const files = input.fileURLs.slice(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  if (input.fileURLs.length > files.length) {
    warnings.push(mNow(ATTACHMENT_LIMIT_MESSAGE));
  }
  picker ??= new T3UIKit();
  let result: Awaited<ReturnType<T3UIKit["importAttachmentFiles"]>>;
  try {
    // The draft may move to a server that takes more, and a repeat takes no place, so the limits
    // apply after the copy.
    result = await picker.importAttachmentFiles(
      files,
      pickerOptions(files.length, PROVIDER_SEND_TURN_MAX_FILE_BYTES),
    );
  } catch {
    if (!readTarget()) return { addedCount: 0, warnings: [] };
    return {
      addedCount: 0,
      warnings: [...warnings, mNow(msg("Could not import shared content."))],
    };
  }
  const attachments = await withoutDuplicates(
    readTarget,
    // Native code stages a shared file as `<position>-<name>`.
    result.attachments.map((file) => ({ ...file, name: file.name.replace(/^\d+-/, "") })),
  );
  const target = readTarget();
  if (target === null) {
    discardAttachmentFiles(attachments);
    return { addedCount: 0, warnings: [] };
  }
  const current = readDraftAttachments(target.key);
  const available = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - current.length;
  const fileLimit = readFileLimit(target.environmentId);
  for (const failed of result.failedNames) {
    warnings.push(mNow(msg`Could not read '${{ name: failed }}'.`));
  }
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= available
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : picked.sizeBytes <= 0
          ? mNow(msg`'${{ name: picked.name }}' is empty or could not be read.`)
          : kind === "image"
            ? picked.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
              ? fileAttachmentTooLargeMessage(picked.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, mNow)
              : null
            : fileLimit === null
              ? mNow(
                  msg`'${{ name: picked.name }}' was skipped because this server does not support files.`,
                )
              : picked.sizeBytes > fileLimit
                ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
                : null;
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!warnings.includes(problem)) warnings.push(problem);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(target.key, target.environmentId, insertInAddedOrder(current, accepted, addition));
  }
  return { addedCount: accepted.length, warnings };
}
