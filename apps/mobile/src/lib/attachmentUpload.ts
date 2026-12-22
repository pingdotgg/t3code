import {
  ConnectionTransientError,
  resolveBridgeApiTicket,
} from "@t3tools/client-runtime/connection";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  isAssetAttachmentNotFoundFailure,
  type NoiseAttachmentTransfer,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, getMessages, type M } from "gt-react-native";

import type {
  ChatFileAttachment,
  ChatImageAttachment,
  EnvironmentId,
  UploadChatImageAttachment,
} from "@t3tools/contracts";
import {
  ATTACHMENT_TRANSFER_CHUNK_BYTES,
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  SSH_BRIDGE_AUTH_HEADER,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "../state/atom-registry";
import { assetEnvironment } from "../state/assets";
import { attachmentEnvironment } from "../state/attachments";
import { environmentSession, readEnvironmentScope } from "../state/session";
import { resolveOwnedComposerAttachmentFileUri } from "./composerAttachmentFiles";
import { retainComposerAttachmentFileForPreview } from "./composerAttachmentPreviewRetention";
import {
  isComposerImageAttachment,
  isFileBackedComposerAttachment,
  type DraftComposerAttachment,
  type DraftComposerImageAttachment,
} from "./composerImages";
import { imageMimeType } from "@t3tools/shared/image";
import { uuidv4 } from "./uuid";
import {
  attachmentUploadError,
  type AttachmentUploadError,
} from "@t3tools/client-runtime/state/attachment-uploads";

export type UploadedMobileAttachment =
  | UploadChatImageAttachment
  | ChatImageAttachment
  | ChatFileAttachment;

export function withUploadedMobileAttachmentReferences(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly uploadedAttachments: ReadonlyArray<UploadedMobileAttachment>;
}): ReadonlyArray<DraftComposerAttachment> {
  return input.attachments.map((attachment, index) => {
    const uploaded = input.uploadedAttachments[index];
    // Files-picked images upload as images; compare wire types to retain uploaded ids and avoid re-uploading.
    const uploadedAs = isComposerImageAttachment(attachment) ? "image" : attachment.type;
    if (
      !uploaded ||
      !("id" in uploaded) ||
      uploadedAs !== uploaded.type ||
      (attachment.uploadedAttachmentId === uploaded.id &&
        attachment.uploadEnvironmentId === input.environmentId)
    ) {
      return attachment;
    }
    return {
      ...attachment,
      uploadedAttachmentId: uploaded.id,
      uploadEnvironmentId: input.environmentId,
    };
  });
}

export async function releasePendingAttachmentUploads(
  environmentId: EnvironmentId,
  attachmentIds: ReadonlyArray<string>,
): Promise<void> {
  const deleteOnce = async (attachmentId: string): Promise<boolean> => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      throw new Error("This connection cannot delete pending attachments.");
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      attachmentEnvironment.remove,
      { environmentId, input: { attachmentId } },
      { reportFailure: false, reportDefect: false },
    );
    return (
      result._tag === "Success" ||
      isAssetAttachmentNotFoundFailure(squashAtomCommandFailure(result))
    );
  };

  const failedAttachmentIds: string[] = [];
  for (const attachmentId of attachmentIds) {
    if (!(await deleteOnce(attachmentId)) && !(await deleteOnce(attachmentId))) {
      failedAttachmentIds.push(attachmentId);
    }
  }
  if (failedAttachmentIds.length > 0) {
    throw new Error(
      `Could not delete ${failedAttachmentIds.length} pending attachment upload(s): ${failedAttachmentIds.join(", ")}.`,
    );
  }
}

async function releaseCreatedUploadsQuietly(
  environmentId: EnvironmentId,
  attachmentIds: ReadonlyArray<string>,
): Promise<void> {
  try {
    await releasePendingAttachmentUploads(environmentId, attachmentIds);
  } catch (error) {
    console.warn("[attachments] could not delete abandoned pending uploads", error);
  }
}

export interface PreparedTurnAttachments {
  readonly status: "ready";
  readonly attachments: ReadonlyArray<UploadedMobileAttachment>;
  readonly draftAttachments: ReadonlyArray<DraftComposerAttachment>;
  readonly pendingAttachmentIds: ReadonlyArray<string>;
}

export type PrepareTurnAttachmentsResult =
  | PreparedTurnAttachments
  | { readonly status: "abandoned" };

/** Promote Files-picked images consistently in headers, payloads and references or ChatImageAttachment rejects them. */
function composerAttachmentWireMimeType(attachment: DraftComposerAttachment, m: M): string {
  if (!isComposerImageAttachment(attachment)) return attachment.mimeType;
  return supportedImageWireMimeType(attachment, m);
}

function supportedImageWireMimeType(
  attachment: DraftComposerAttachment,
  m: M,
): (typeof PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES)[number] {
  const inferred = imageMimeType(attachment);
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (type) => type === attachment.mimeType.toLowerCase() || type === inferred,
  );
  if (!mimeType) {
    throw new Error(m(msg`Unsupported image type for '${{ name: attachment.name }}'.`));
  }
  return mimeType;
}

function uploadedReference(
  attachment: DraftComposerAttachment,
  id: string,
  m: M,
): ChatImageAttachment | ChatFileAttachment {
  const fields = {
    id,
    name: attachment.name,
    mimeType: composerAttachmentWireMimeType(attachment, m),
    sizeBytes: attachment.sizeBytes,
  };
  return isComposerImageAttachment(attachment)
    ? { type: "image", ...fields }
    : {
        type: "file",
        ...fields,
        ...(attachment.source ? { source: attachment.source } : {}),
      };
}

function attachmentUploadInput(attachment: DraftComposerAttachment, m: M) {
  const fields = { name: attachment.name, sizeBytes: attachment.sizeBytes };
  return isComposerImageAttachment(attachment)
    ? { ...fields, mimeType: supportedImageWireMimeType(attachment, m) }
    : { type: "file" as const, ...fields, mimeType: attachment.mimeType };
}

async function toUploadChatImageAttachments(
  attachments: ReadonlyArray<DraftComposerImageAttachment>,
): Promise<ReadonlyArray<UploadChatImageAttachment>> {
  return Promise.all(
    attachments.map(async (attachment) => ({
      type: attachment.type,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      dataUrl: await composerImageAttachmentDataUrl(attachment),
    })),
  );
}

async function composerImageAttachmentDataUrl(
  attachment: DraftComposerImageAttachment,
): Promise<string> {
  if (attachment.dataUrl !== undefined) {
    return attachment.dataUrl;
  }
  if (!isFileBackedComposerAttachment(attachment)) {
    throw new Error(`'${attachment.name}' is no longer available. Attach the image again.`);
  }
  const release = retainComposerAttachmentFileForPreview(attachment);
  try {
    const { File, Paths } = await import("expo-file-system");
    const uri =
      resolveOwnedComposerAttachmentFileUri(attachment.fileUri, Paths.document.uri) ??
      attachment.fileUri;
    const base64 = await new File(uri).base64();
    return `data:${attachment.mimeType};base64,${base64}`;
  } finally {
    release();
  }
}

const UPLOAD_STALL_CHECK_MS = 10_000;
const RETRYABLE_UPLOAD_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const uploadSource = Effect.fn("ComposerAttachments.uploadSource")(function* (
  attachment: DraftComposerAttachment,
  { File, Paths }: typeof import("expo-file-system"),
) {
  const fileUri = attachment.fileUri;
  if (fileUri !== undefined) {
    return yield* Effect.try({
      try: () =>
        new File(resolveOwnedComposerAttachmentFileUri(fileUri, Paths.document.uri) ?? fileUri),
      catch: attachmentUploadError,
    });
  }
  const dataUrl = attachment.type === "image" ? attachment.dataUrl : undefined;
  if (dataUrl === undefined) {
    return yield* attachmentUploadError(
      new Error(`'${attachment.name}' is no longer available. Attach the image again.`),
    );
  }
  const file = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new File(Paths.cache, `t3-upload-${uuidv4()}`),
      catch: attachmentUploadError,
    }),
    (temp) =>
      Effect.sync(() => {
        if (temp.exists) temp.delete();
      }),
  );
  yield* Effect.tryPromise({
    try: async () => {
      file.create();
      await file.write(dataUrl.slice(dataUrl.indexOf(",") + 1), { encoding: "base64" });
    },
    catch: attachmentUploadError,
  }).pipe(Effect.uninterruptible);
  return file;
});

const isConnectionTransientError = Schema.is(ConnectionTransientError);

const uploadFileBytes = Effect.fn("ComposerAttachments.uploadFileBytes")(function* (
  environmentId: EnvironmentId,
  attachment: DraftComposerAttachment,
  url: string,
  onProgress?: (progress: number) => void,
  onTransportFailure?: () => void,
) {
  const m = yield* Effect.promise(() => getMessages());
  const fs = yield* Effect.promise(() => import("expo-file-system"));
  const file = yield* uploadSource(attachment, fs);
  const connectionOpt = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  const bridgeHeaders: Record<string, string> = {};
  if (
    Option.isSome(connectionOpt) &&
    connectionOpt.value.bridgeAuth !== undefined &&
    connectionOpt.value.mediaOrigins === undefined
  ) {
    const bridgeTicket = yield* resolveBridgeApiTicket(connectionOpt.value.bridgeAuth);
    if (bridgeTicket !== undefined) {
      bridgeHeaders[SSH_BRIDGE_AUTH_HEADER] = `Bearer ${bridgeTicket}`;
    }
  }
  const result = yield* Effect.tryPromise({
    try: async (signal) => {
      const m = await getMessages();
      requireUploadAccess(environmentId, m);
      const prepared = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      if (Option.isNone(prepared) || prepared.value.transport === "noise") {
        throw new Error(m(msg("The environment is not connected.")));
      }
      // Native uploads to an origin that stopped accepting connections can hang without rejecting.
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const armStallCheck = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          onTransportFailure?.();
          armStallCheck();
        }, UPLOAD_STALL_CHECK_MS);
      };
      armStallCheck();
      let result: Awaited<ReturnType<typeof file.upload>>;
      try {
        result = await file.upload(url, {
          httpMethod: "POST",
          uploadType: fs.UploadType.BINARY_CONTENT,
          headers: {
            "Content-Type": composerAttachmentWireMimeType(attachment, m),
            ...bridgeHeaders,
          },
          signal,
          // Native events carry Int64 counts, which expo-modules-jsi delivers as BigInt despite the `number` type.
          onProgress: ({ bytesSent, totalBytes }) => {
            armStallCheck();
            const total = Number(totalBytes);
            if (total > 0) onProgress?.(Number(bytesSent) / total);
          },
        });
      } catch (cause) {
        if (signal.aborted || !file.exists) throw cause;
        // A file that exists but cannot be read fails the same way on every attempt.
        try {
          file.open(fs.FileMode.ReadOnly).close();
        } catch {
          throw cause;
        }
        onTransportFailure?.();
        // Expo reports network failures in localized text. Keep the send at the head of the outbox.
        throw new ConnectionTransientError({
          reason: "transport",
          detail: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        clearTimeout(stallTimer);
      }
      return result;
    },
    catch: (cause) => (isConnectionTransientError(cause) ? cause : attachmentUploadError(cause)),
  });
  if (result.status < 200 || result.status >= 300) {
    const detail = m(
      msg`Upload failed for '${{ name: attachment.name }}' (${{ status: String(result.status) }}).`,
    );
    if (RETRYABLE_UPLOAD_STATUSES.has(result.status)) {
      return yield* new ConnectionTransientError({
        reason: "remote-unavailable",
        httpStatus: result.status,
        detail,
      });
    }
    return yield* attachmentUploadError(new Error(detail));
  }
}, Effect.scoped);

const noiseTransferForUpload = Effect.fn("ComposerAttachments.noiseTransferForUpload")(function* (
  environmentId: EnvironmentId,
) {
  const m = yield* Effect.promise(() => getMessages());
  const prepared = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (Option.isNone(prepared)) {
    return yield* attachmentUploadError(new Error(m(msg("The environment is not connected."))));
  }
  if (prepared.value.transport !== "noise") return null;
  return yield* attachmentEnvironment.openNoiseTransfer
    .run(appAtomRegistry, { environmentId, input: undefined })
    .pipe(Effect.mapError(attachmentUploadError));
});

export const verifyComposerAttachmentUpload = Effect.fn("ComposerAttachments.verifyUpload")(
  function* (
    environmentId: EnvironmentId,
    attachmentId: string,
    opened?: NoiseAttachmentTransfer | null,
  ) {
    const transfer = opened === undefined ? yield* noiseTransferForUpload(environmentId) : opened;
    if (transfer) {
      return yield* transfer.readChunk({ attachmentId, offset: 0, length: 0 }).pipe(
        Effect.as(true),
        Effect.catchIf(isAssetAttachmentNotFoundFailure, () => Effect.succeed(false)),
        Effect.mapError(attachmentUploadError),
      );
    }
    const verification = yield* verifyPersistedAttachmentUpload({
      registry: appAtomRegistry,
      createAssetUrl: assetEnvironment.createUrl,
      environmentId,
      attachmentId,
    });
    if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
    return verification.status === "verified";
  },
);

const uploadNoiseFile = Effect.fn("ComposerAttachments.uploadNoiseFile")(function* (
  transfer: NoiseAttachmentTransfer,
  attachment: DraftComposerAttachment,
  onProgress?: (progress: number) => void,
) {
  const m = yield* Effect.promise(() => getMessages());
  const fs = yield* Effect.promise(() => import("expo-file-system"));
  const file = yield* uploadSource(attachment, fs);
  const handle = yield* Effect.acquireRelease(
    Effect.try({ try: () => file.open(fs.FileMode.ReadOnly), catch: attachmentUploadError }),
    (reader) => Effect.sync(() => reader.close()),
  );
  const read = (length: number) =>
    Effect.tryPromise({
      try: () => handle.readBytes(length),
      catch: attachmentUploadError,
    }).pipe(Effect.uninterruptible);
  return yield* Effect.acquireUseRelease(
    transfer.beginUpload(attachmentUploadInput(attachment, m)),
    ({ attachmentId }) =>
      Effect.gen(function* () {
        let offset = 0;
        while (offset < attachment.sizeBytes) {
          const data = yield* read(
            Math.min(ATTACHMENT_TRANSFER_CHUNK_BYTES, attachment.sizeBytes - offset),
          );
          const end = offset + data.length;
          if (
            data.length === 0 ||
            end > attachment.sizeBytes ||
            (end === attachment.sizeBytes && (yield* read(1)).length !== 0)
          ) {
            return yield* attachmentUploadError(
              new Error(m(msg`Upload failed for ''${{ name: attachment.name }}''.`)),
            );
          }
          yield* transfer.writeChunk({ attachmentId, offset, data });
          offset = end;
          onProgress?.(offset / attachment.sizeBytes);
        }
        return attachmentId;
      }),
    ({ attachmentId }, exit) =>
      Exit.isFailure(exit) ? transfer.remove({ attachmentId }).pipe(Effect.ignore) : Effect.void,
  ).pipe(Effect.mapError(attachmentUploadError));
}, Effect.scoped);

function requireUploadAccess(environmentId: EnvironmentId, m: M): void {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    throw new Error(m(msg("This connection cannot upload attachments.")));
  }
}

/**
 * Uploads one attachment and returns its uploaded id, reusing an earlier upload the server
 * still has. Interrupting it aborts the native transfer and deletes the pending upload it minted;
 * a failed transfer deletes it too.
 */
export const uploadComposerAttachment = Effect.fn("uploadComposerAttachment")(function* (
  environmentId: EnvironmentId,
  attachment: DraftComposerAttachment,
  onProgress?: (progress: number) => void,
) {
  const m = yield* Effect.promise(() => getMessages());
  yield* Effect.try({
    try: () => requireUploadAccess(environmentId, m),
    catch: attachmentUploadError,
  });
  const transfer = yield* noiseTransferForUpload(environmentId);
  if (
    attachment.uploadEnvironmentId === environmentId &&
    attachment.uploadedAttachmentId !== undefined
  ) {
    if (
      yield* verifyComposerAttachmentUpload(
        environmentId,
        attachment.uploadedAttachmentId,
        transfer,
      )
    ) {
      return attachment.uploadedAttachmentId;
    }
  }
  yield* Effect.try({
    try: () => requireUploadAccess(environmentId, m),
    catch: attachmentUploadError,
  });
  if (transfer) return yield* uploadNoiseFile(transfer, attachment, onProgress);
  const checkHttpOrigin = () => {
    void runAtomCommand(appAtomRegistry, attachmentEnvironment.checkHttpOrigin, environmentId, {
      reportFailure: false,
      reportDefect: false,
    });
  };
  const result = yield* runAttachmentUploadCycle({
    registry: appAtomRegistry,
    createUploadUrl: attachmentEnvironment.createUploadUrl,
    remove: attachmentEnvironment.remove,
    environmentId,
    upload: attachmentUploadInput(attachment, m),
    // Resolve at transfer time; reconnects may change the base URL.
    resolveUploadUrl: (relativeUrl) => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return null;
      const connection = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      return Option.isNone(connection) || connection.value.transport === "noise"
        ? null
        : resolveAssetUrl(connection.value.httpBaseUrl, relativeUrl);
    },
    transport: (url) =>
      uploadFileBytes(environmentId, attachment, url, onProgress, checkHttpOrigin),
  });
  if (result.status === "uploaded") return result.attachmentId;
  if (result.attachmentId !== null) {
    yield* Effect.promise(() =>
      releaseCreatedUploadsQuietly(environmentId, [result.attachmentId!]),
    );
  }
  return yield* attachmentUploadError(
    result.step === "resolve-url" &&
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      ? new Error(m(msg("This connection cannot upload attachments.")))
      : result.error instanceof Error
        ? result.error
        : new Error(m(msg`Upload failed for '${{ name: attachment.name }}'.`)),
  );
});

/**
 * Turns a message's attachments into wire references. `uploadAttachment` is the shared upload
 * registry, so a send joins an upload the composer already started; interrupting this stops
 * waiting without cancelling that shared upload. persistUploadedReferences runs only for new
 * uploaded ids; save them to their owner so crash retries reuse bytes.
 */
export const prepareTurnAttachments = Effect.fn("prepareTurnAttachments")(function* (input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly supportsImageUploads?: boolean;
  readonly uploadAttachment: (
    attachment: DraftComposerAttachment,
  ) => Effect.Effect<string, AttachmentUploadError>;
  readonly persistUploadedReferences?: (
    draftAttachments: ReadonlyArray<DraftComposerAttachment>,
  ) => Effect.Effect<"persisted" | "abandon">;
}) {
  const { environmentId } = input;
  const inlineImages = (attachments: ReadonlyArray<DraftComposerAttachment>) =>
    Effect.tryPromise({
      try: () =>
        toUploadChatImageAttachments(
          attachments.filter(
            (attachment): attachment is DraftComposerImageAttachment => attachment.type === "image",
          ),
        ),
      catch: attachmentUploadError,
    });
  const files = input.attachments.filter((attachment) => attachment.type === "file");
  const uploadImages =
    input.supportsImageUploads ||
    (files.length !== input.attachments.length &&
      Option.exists(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
        (connection) => connection.transport === "noise",
      ));
  if (input.attachments.length === 0 || (files.length === 0 && !uploadImages)) {
    const imageAttachments = yield* inlineImages(input.attachments);
    return {
      status: "ready",
      attachments: imageAttachments,
      draftAttachments: input.attachments,
      pendingAttachmentIds: [],
    } satisfies PreparedTurnAttachments as PrepareTurnAttachmentsResult;
  }

  const m = yield* Effect.promise(() => getMessages());
  yield* Effect.try({
    try: () => requireUploadAccess(environmentId, m),
    catch: attachmentUploadError,
  });
  const upload = (
    attachment: DraftComposerAttachment,
  ): Effect.Effect<ReadonlyArray<UploadedMobileAttachment>, AttachmentUploadError> =>
    attachment.type === "image" && !uploadImages
      ? inlineImages([attachment])
      : Effect.map(input.uploadAttachment(attachment), (id) => [
          uploadedReference(attachment, id, m),
        ]);
  // Joined all at once: an upload that ends while the send waits for another one is let go, and
  // a send that joined it only then would send its bytes again.
  const uploadedAttachments = (yield* Effect.forEach(input.attachments, upload, {
    concurrency: "unbounded",
  })).flat();
  const pendingAttachmentIds = uploadedAttachments.flatMap((uploaded) =>
    "dataUrl" in uploaded ? [] : [uploaded.id],
  );

  const draftAttachments = withUploadedMobileAttachmentReferences({
    environmentId,
    attachments: input.attachments,
    uploadedAttachments,
  });
  const referencesChanged = draftAttachments.some(
    (attachment, index) => attachment !== input.attachments[index],
  );
  if (
    referencesChanged &&
    input.persistUploadedReferences &&
    (yield* input.persistUploadedReferences(draftAttachments)) === "abandon"
  ) {
    return { status: "abandoned" } as PrepareTurnAttachmentsResult;
  }
  return {
    status: "ready",
    attachments: uploadedAttachments,
    draftAttachments,
    pendingAttachmentIds,
  } satisfies PreparedTurnAttachments as PrepareTurnAttachmentsResult;
});
