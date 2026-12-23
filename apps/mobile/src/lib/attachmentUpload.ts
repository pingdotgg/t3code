import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  awaitUploadRoute,
  fileAttachmentTooLargeMessage,
  isAssetAttachmentNotFoundFailure,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { getMessages, msg } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";
import { translatableDetail, translatableError } from "@t3tools/client-runtime/errors";
import type {
  ChatFileAttachment,
  ChatImageAttachment,
  EnvironmentId,
  UploadChatImageAttachment,
} from "@t3tools/contracts";
import {
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../state/atom-registry";
import { assetEnvironment } from "../state/assets";
import { attachmentEnvironment } from "../state/attachments";
import { serverEnvironment } from "../state/server";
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
function composerAttachmentWireMimeType(attachment: DraftComposerAttachment): string {
  if (!isComposerImageAttachment(attachment)) return attachment.mimeType;
  return supportedImageWireMimeType(attachment);
}

function supportedImageWireMimeType(
  attachment: DraftComposerAttachment,
): (typeof PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES)[number] {
  const inferred = imageMimeType(attachment);
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (type) => type === attachment.mimeType.toLowerCase() || type === inferred,
  );
  if (!mimeType) {
    throw translatableError(msg`Unsupported image type for '${{ name: attachment.name }}'.`);
  }
  return mimeType;
}

function uploadedReference(
  attachment: DraftComposerAttachment,
  id: string,
): ChatImageAttachment | ChatFileAttachment {
  const fields = {
    id,
    name: attachment.name,
    mimeType: composerAttachmentWireMimeType(attachment),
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

function attachmentUploadInput(attachment: DraftComposerAttachment) {
  const fields = { name: attachment.name, sizeBytes: attachment.sizeBytes };
  return isComposerImageAttachment(attachment)
    ? { ...fields, mimeType: supportedImageWireMimeType(attachment) }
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

async function uploadFileBytes(
  environmentId: EnvironmentId,
  attachment: DraftComposerAttachment,
  url: string,
  signal: AbortSignal,
  onProgress?: (progress: number) => void,
  onTransportFailure?: () => void,
): Promise<void> {
  const { File, FileMode, Paths, UploadType } = await import("expo-file-system");
  if (signal.aborted) throw new Error("Upload cancelled.");
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    throw translatableError(msg("This connection cannot upload attachments."));
  }
  const fileUri = attachment.fileUri;
  const inlineDataUrl = attachment.type === "image" ? attachment.dataUrl : undefined;
  if (fileUri === undefined && inlineDataUrl === undefined) {
    throw new Error(`'${attachment.name}' is no longer available. Attach the image again.`);
  }
  const file =
    fileUri === undefined
      ? new File(Paths.cache, `t3-upload-${uuidv4()}`)
      : new File(resolveOwnedComposerAttachmentFileUri(fileUri, Paths.document.uri) ?? fileUri);
  try {
    if (fileUri === undefined && inlineDataUrl !== undefined) {
      file.create();
      await file.write(inlineDataUrl.slice(inlineDataUrl.indexOf(",") + 1), {
        encoding: "base64",
      });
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
        uploadType: UploadType.BINARY_CONTENT,
        headers: { "Content-Type": composerAttachmentWireMimeType(attachment) },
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
        file.open(FileMode.ReadOnly).close();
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
    if (result.status < 200 || result.status >= 300) {
      const detail = msg`Upload failed for '${{ name: attachment.name }}' (${{ status: String(result.status) }}).`;
      if (RETRYABLE_UPLOAD_STATUSES.has(result.status)) {
        throw new ConnectionTransientError({
          reason: "remote-unavailable",
          httpStatus: result.status,
          ...translatableDetail(detail),
        });
      }
      throw translatableError(detail);
    }
  } finally {
    if (fileUri === undefined && file.exists) file.delete();
  }
}

function requireUploadAccess(environmentId: EnvironmentId): void {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    throw translatableError(msg("This connection cannot upload attachments."));
  }
}

/** The largest file the environment takes over its route right now. */
function readMaxFileUploadBytes(environmentId: EnvironmentId): number | undefined {
  return appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities.fileAttachments?.maxUploadBytes;
}

/** The limit for files that just arrived from a picker or another app. */
export async function uploadLimitForArrival(
  environmentId: EnvironmentId,
  largestBytes: number,
): Promise<number | undefined> {
  await awaitUploadRoute(
    appAtomRegistry,
    environmentSession.initialConfigValueAtom(environmentId),
    largestBytes,
  );
  return readMaxFileUploadBytes(environmentId);
}

/**
 * Why a send must not go out: a file attached on a direct route can exceed the limit of the
 * route in use now. Between routes there is no limit to judge by, so nothing is refused.
 */
export function attachmentRouteRefusal(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftComposerAttachment>,
  resolve: MessageResolver,
): string | null {
  const maxBytes = readMaxFileUploadBytes(environmentId);
  if (maxBytes === undefined) return null;
  const session = appAtomRegistry.get(environmentSession.initialConfigValueAtom(environmentId));
  if (session === null) return null;
  const oversized = attachments.find(
    ({ type, sizeBytes }) => type === "file" && sizeBytes > maxBytes,
  );
  return oversized ? fileAttachmentTooLargeMessage(oversized.name, maxBytes, resolve) : null;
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
  yield* Effect.try({
    try: () => requireUploadAccess(environmentId),
    catch: attachmentUploadError,
  });
  if (
    attachment.uploadEnvironmentId === environmentId &&
    attachment.uploadedAttachmentId !== undefined
  ) {
    const verification = yield* verifyPersistedAttachmentUpload({
      registry: appAtomRegistry,
      createAssetUrl: assetEnvironment.createUrl,
      environmentId,
      attachmentId: attachment.uploadedAttachmentId,
    });
    if (verification.status === "failed") {
      return yield* attachmentUploadError(verification.error);
    }
    if (verification.status === "verified") return attachment.uploadedAttachmentId;
  }
  yield* Effect.try({
    try: () => requireUploadAccess(environmentId),
    catch: attachmentUploadError,
  });
  if (
    Option.isNone(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    )
  ) {
    return yield* attachmentUploadError(
      translatableError(msg("The environment is not connected.")),
    );
  }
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
    upload: attachmentUploadInput(attachment),
    // Resolve at transfer time; reconnects may change the base URL.
    resolveUploadUrl: (relativeUrl) => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return null;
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
          uploadFileBytes(environmentId, attachment, url, signal, onProgress, checkHttpOrigin),
        catch: attachmentUploadError,
      }),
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
      ? translatableError(msg("This connection cannot upload attachments."))
      : result.error instanceof Error
        ? result.error
        : translatableError(msg`Upload failed for '${{ name: attachment.name }}'.`),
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
  if (input.attachments.length === 0 || (files.length === 0 && !input.supportsImageUploads)) {
    const imageAttachments = yield* inlineImages(input.attachments);
    return {
      status: "ready",
      attachments: imageAttachments,
      draftAttachments: input.attachments,
      pendingAttachmentIds: [],
    } satisfies PreparedTurnAttachments as PrepareTurnAttachmentsResult;
  }

  yield* Effect.try({
    try: () => requireUploadAccess(environmentId),
    catch: attachmentUploadError,
  });
  const refuseOversized = Effect.gen(function* () {
    const resolve = yield* Effect.promise(() => getMessages());
    const refusal = attachmentRouteRefusal(environmentId, input.attachments, resolve);
    if (refusal !== null) return yield* attachmentUploadError(new Error(refusal));
  });
  yield* refuseOversized;
  const upload = (
    attachment: DraftComposerAttachment,
  ): Effect.Effect<ReadonlyArray<UploadedMobileAttachment>, AttachmentUploadError> =>
    attachment.type === "image" && !input.supportsImageUploads
      ? inlineImages([attachment])
      : Effect.map(input.uploadAttachment(attachment), (id) => [uploadedReference(attachment, id)]);
  // Joined all at once: an upload that ends while the send waits for another one is let go, and
  // a send that joined it only then would send its bytes again.
  const uploadedAttachments = (yield* Effect.forEach(input.attachments, upload, {
    concurrency: "unbounded",
  })).flat();
  // The route can change while the send waits for its uploads.
  yield* refuseOversized;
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
