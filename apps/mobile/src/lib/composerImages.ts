import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type PastedTextAttachmentSource,
  type UploadChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { AttachmentUploadStatus } from "@t3tools/client-runtime/state/attachment-uploads";
import * as Schema from "effect/Schema";
import type { ImagePickerResult } from "expo-image-picker";
import type { DocumentPickerResult } from "expo-document-picker";
import { getMessages, msg } from "gt-react-native";
import { estimateBase64ByteSize } from "./base64";
import {
  COMPOSER_ATTACHMENT_DIRECTORY,
  isComposerAttachmentFileRetained,
  resolveOwnedComposerAttachmentFileUri,
  isPickerCacheFile,
  isTemporaryCaptureFile,
} from "./composerAttachmentFiles";
import { imageMimeType, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import {
  fitComposerImage,
  fitComposerImageFile,
  removePhotoRender,
  renderPhoto,
  renderPhotoFile,
} from "./composerImageFit";
import { beginForegroundHandoff } from "./foreground-handoff";
import { uuidv4 } from "./uuid";
import { writeFileAtomically } from "./atomic-file";
import type { PickedSheetItem } from "../features/attachments/attachmentSheetStore";

export interface DraftComposerImageAttachment extends Omit<UploadChatImageAttachment, "dataUrl"> {
  readonly id: string;
  readonly previewUri: string;
  readonly fileUri?: string;
  readonly dataUrl?: string;
  /** Every paste is stored under a new file name, so only this tells a repeated paste apart. */
  readonly contentDigest?: string;
  readonly uploadedAttachmentId?: string;
  readonly uploadEnvironmentId?: EnvironmentId;
}

class ComposerFileValidationError extends Schema.TaggedError<ComposerFileValidationError>()(
  "ComposerFileValidationError",
  { message: Schema.String },
) {}

export const isComposerFileValidationError = Schema.is(ComposerFileValidationError);

export interface DraftComposerFileAttachment {
  readonly id: string;
  readonly type: "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly fileUri: string;
  readonly source?: PastedTextAttachmentSource;
  readonly uploadedAttachmentId?: string;
  readonly uploadEnvironmentId?: EnvironmentId;
}

export async function createPastedTextComposerAttachment(input: {
  readonly text: string;
  readonly name: string;
  readonly maxBytes: number;
}): Promise<DraftComposerFileAttachment> {
  const m = await getMessages();
  if (!input.text) {
    throw new Error(m(msg("Clipboard is empty.")));
  }
  return createGeneratedComposerAttachment({
    name: input.name,
    maxBytes: input.maxBytes,
    contents: input.text,
    mimeType: "text/plain;charset=utf-8",
    source: { _tag: "pasted-text" },
  });
}

export async function createGeneratedComposerAttachment(input: {
  readonly name: string;
  readonly contents: string | Uint8Array;
  readonly mimeType: string;
  readonly maxBytes: number;
  readonly source?: PastedTextAttachmentSource;
}): Promise<DraftComposerFileAttachment> {
  const sizeBytes =
    typeof input.contents === "string"
      ? new TextEncoder().encode(input.contents).byteLength
      : input.contents.byteLength;
  if (sizeBytes > input.maxBytes) {
    const m = await getMessages();
    throw new Error(fileAttachmentTooLargeMessage(input.name, input.maxBytes, m));
  }

  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, `${uuidv4()}-${input.name}`);
  await writeFileAtomically(file, input.contents);
  return {
    id: uuidv4(),
    type: "file",
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes,
    fileUri: file.uri,
    ...(input.source ? { source: input.source } : {}),
  };
}

export type DraftComposerAttachment = DraftComposerImageAttachment | DraftComposerFileAttachment;

/**
 * Non-media attachments require chip references; missing references mean lost draft files.
 * A chip cannot retry an upload or show its progress, so a document whose upload failed joins
 * the strip until its retry finishes.
 */
export function composerStripAttachments(
  attachments: ReadonlyArray<DraftComposerAttachment>,
  uploadStatus: (attachment: DraftComposerAttachment) => AttachmentUploadStatus | undefined,
): ReadonlyArray<DraftComposerAttachment> {
  return attachments.filter((attachment) => {
    if (
      attachment.type === "image" ||
      imageMimeType(attachment) !== null ||
      videoMimeType(attachment) !== null ||
      voiceMessageDuration(attachment) !== null
    ) {
      return true;
    }
    const upload = uploadStatus(attachment);
    return (
      upload?.status === "failed" || (upload?.status === "uploading" && upload.retrying === true)
    );
  });
}

/** Promote legacy document-picked images only when their originals fit the image contract. */
export function isComposerImageAttachment(
  attachment: DraftComposerAttachment,
): attachment is DraftComposerImageAttachment {
  return (
    attachment.type === "image" ||
    (attachment.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES &&
      imageMimeType(attachment) !== null)
  );
}

export type FileBackedComposerAttachment = DraftComposerAttachment & { readonly fileUri: string };

export function isFileBackedComposerAttachment(
  attachment: DraftComposerAttachment,
): attachment is FileBackedComposerAttachment {
  return attachment.fileUri !== undefined;
}

/** Legacy inline images have only a local draft id, so a remote asset lookup cannot load them. */
export function composerAttachmentInlineUri(
  attachment: DraftComposerAttachment | undefined,
): string | undefined {
  if (attachment === undefined || isFileBackedComposerAttachment(attachment)) return undefined;
  return attachment.type === "image" ? (attachment.dataUrl ?? attachment.previewUri) : undefined;
}

const OWNED_PASTED_IMAGE_DIRECTORY = "t3-composer-paste";

// Android's java.net.URI rejects characters expo-file-system leaves unencoded, such as `[` and `]`.
function safeComposerAttachmentName(name: string): string {
  return name.replace(/[^\w. -]/g, "-") || "file";
}

export async function persistComposerAttachmentFile(
  uri: string,
  name: string,
  maxBytes?: number,
): Promise<string> {
  const m = await getMessages();
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  const prefix = `${uuidv4()}-`;
  // The basename is ASCII. Keep its tail for the extension within the 255-byte filesystem limit.
  const nameBudget = 255 - prefix.length;
  const destination = new File(
    directory,
    prefix + safeComposerAttachmentName(name).slice(-nameBudget),
  );
  if (maxBytes !== undefined && uri.startsWith("content:")) {
    // Android providers may report no size or a wrong one, and copy() would store the whole file.
    const { requireNativeModule } = await import("expo");
    const fits = await requireNativeModule<{
      copyContentWithinLimit(uri: string, target: string, maxBytes: number): Promise<boolean>;
    }>("T3NativeControls").copyContentWithinLimit(uri, destination.uri, maxBytes);
    if (!fits) {
      throw new ComposerFileValidationError({
        message: fileAttachmentTooLargeMessage(name, maxBytes, m),
      });
    }
    return destination.uri;
  }
  const source = new File(uri);
  const sourceSize = source.size;

  if (maxBytes !== undefined && sourceSize !== null && sourceSize > maxBytes) {
    throw new ComposerFileValidationError({
      message: fileAttachmentTooLargeMessage(name, maxBytes, m),
    });
  }
  try {
    await source.copy(destination);
  } catch (error) {
    // Failed copies may leave untracked partial files; delete before surfacing failure.
    try {
      if (destination.exists) {
        destination.delete();
      }
    } catch (cleanupError) {
      console.warn("[composer-attachments] could not remove a partial copy", cleanupError);
    }
    throw error;
  }
  // Android content streams may exceed reported size; validate the persisted copy.
  const copiedSize = destination.size;
  if (maxBytes !== undefined && copiedSize !== null && copiedSize > maxBytes) {
    try {
      if (destination.exists) {
        destination.delete();
      }
    } catch (cleanupError) {
      console.warn("[composer-attachments] could not remove an oversized copy", cleanupError);
    }
    throw new ComposerFileValidationError({
      message: fileAttachmentTooLargeMessage(name, maxBytes, m),
    });
  }
  return destination.uri;
}

async function ownedComposerImageAttachment(input: {
  readonly fileUri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly contentDigest?: string;
}): Promise<DraftComposerImageAttachment> {
  const m = await getMessages();
  try {
    const { File } = await import("expo-file-system");
    const sizeBytes = new File(input.fileUri).size;
    if (sizeBytes === null || sizeBytes <= 0) {
      throw new Error(m(msg`'${{ name: input.name }}' is empty or could not be read.`));
    }
    if (sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      throw new Error(
        fileAttachmentTooLargeMessage(input.name, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, m),
      );
    }
    return {
      ...input,
      id: uuidv4(),
      type: "image",
      sizeBytes,
      previewUri: input.fileUri,
    };
  } catch (error) {
    await removePersistedComposerAttachmentFile(input.fileUri);
    throw error;
  }
}

export async function removePersistedComposerAttachmentFile(uri: string): Promise<void> {
  try {
    const { File, Paths } = await import("expo-file-system");
    const ownedUri = resolveOwnedComposerAttachmentFileUri(uri, Paths.document.uri);
    if (ownedUri === null || isComposerAttachmentFileRetained(ownedUri)) {
      return;
    }
    const file = new File(ownedUri);
    if (file.exists) {
      file.delete();
    }
  } catch (error) {
    console.warn("[composer-attachments] could not remove local file", error);
  }
}

export async function createComposerFileAttachment(input: {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number | null;
  readonly maxBytes: number;
}): Promise<DraftComposerFileAttachment> {
  const m = await getMessages();
  if (input.sizeBytes !== null && input.sizeBytes > input.maxBytes) {
    throw new ComposerFileValidationError({
      message: fileAttachmentTooLargeMessage(input.name, input.maxBytes, m),
    });
  }
  const { File } = await import("expo-file-system");
  const fileUri = await persistComposerAttachmentFile(input.uri, input.name, input.maxBytes);
  try {
    const sizeBytes = new File(fileUri).size ?? input.sizeBytes ?? 0;
    if (sizeBytes <= 0) {
      throw new ComposerFileValidationError({
        message: m(msg`'${{ name: input.name }}' is empty or could not be read.`),
      });
    }
    if (sizeBytes > input.maxBytes) {
      throw new ComposerFileValidationError({
        message: fileAttachmentTooLargeMessage(input.name, input.maxBytes, m),
      });
    }
    return {
      id: uuidv4(),
      type: "file",
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes,
      fileUri,
    };
  } catch (error) {
    await removePersistedComposerAttachmentFile(fileUri);
    throw error;
  }
}

/** Deletes the cache copies Expo's document and photo pickers made once they are consumed. */
export async function removePickerCacheFiles(uris: ReadonlyArray<string>): Promise<void> {
  if (uris.length === 0) {
    return;
  }
  const { File, Paths } = await import("expo-file-system");
  for (const uri of uris) {
    if (!isPickerCacheFile(uri, Paths.cache.uri)) {
      continue;
    }
    try {
      const file = new File(uri);
      if (file.exists) {
        file.delete();
      }
    } catch (error) {
      console.warn("[composer-attachments] could not remove picker cache copy", error);
    }
  }
}

/** How many of the prepared attachments take a slot, when the draft's server may refuse some later. */
type CountAccepted = (attachments: ReadonlyArray<DraftComposerAttachment>) => number;

export async function pickComposerFiles(input: {
  readonly existingCount: number;
  readonly maxBytes?: number;
  readonly countAccepted?: CountAccepted;
  readonly acceptSelection?: () => boolean;
  readonly resizeImages?: boolean;
}): Promise<{
  readonly files: ReadonlyArray<DraftComposerAttachment>;
  readonly error: string | null;
}> {
  const m = await getMessages();
  const remainingSlots = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  if (remainingSlots <= 0) {
    return {
      files: [],
      error: m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
      ),
    };
  }

  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  let result: DocumentPickerResult;
  try {
    result = await getDocumentAsync({
      multiple: true,
      // Android would copy a file of any size here, before the attachment limit applies.
      copyToCacheDirectory: process.env.EXPO_OS !== "android",
    });
  } catch (cause) {
    return {
      files: [],
      error: errorDisplayMessage(cause, m) ?? m(msg("Could not open the file picker.")),
    };
  } finally {
    endHandoff();
  }
  if (result.canceled) {
    return { files: [], error: null };
  }

  const stagedUris = result.assets.map((asset) => asset.uri);
  try {
    if (input.acceptSelection?.() === false) {
      return { files: [], error: null };
    }

    const maxBytes = clampFileAttachmentUploadBytes(
      input.maxBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    );
    const attachments: DraftComposerAttachment[] = [];
    let error: string | null = null;
    let exceededAttachmentLimit = false;
    for (const file of result.assets) {
      if ((input.countAccepted?.(attachments) ?? attachments.length) >= remainingSlots) {
        exceededAttachmentLimit = true;
        break;
      }
      // SAF can return blank display names, but the wire contract rejects them; fill before persisting.
      const name = file.name.trim().length > 0 ? file.name : "file";
      try {
        const mimeType = imageMimeType({ name, mimeType: file.mimeType ?? "" });
        const attachment = await createComposerFileAttachment({
          uri: file.uri,
          name,
          mimeType: file.mimeType || "application/octet-stream",
          sizeBytes: file.size ?? null,
          maxBytes:
            mimeType === null ? maxBytes : Math.max(maxBytes, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES),
        });
        if (mimeType === null || attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
          attachments.push(attachment);
          continue;
        }
        let fileUri = attachment.fileUri;
        let renderUri: string | undefined;
        try {
          const candidate = await fitComposerImageFile({
            uri: fileUri,
            mimeType,
            resize: input.resizeImages,
          }).catch(() => {
            throw new Error(m(msg`'${{ name }}' is empty or could not be read.`));
          });
          renderUri = candidate?.uri;
          const fitted =
            candidate !== null && candidate.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
              ? candidate
              : null;
          if (fitted !== null) {
            fileUri = await persistComposerAttachmentFile(
              fitted.uri,
              name,
              PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
            );
            await removePersistedComposerAttachmentFile(attachment.fileUri);
          }
        } catch (cause) {
          await removePersistedComposerAttachmentFile(attachment.fileUri);
          throw cause;
        } finally {
          if (renderUri !== undefined) await removePhotoRender(renderUri);
        }
        attachments.push(await ownedComposerImageAttachment({ fileUri, name, mimeType }));
      } catch (cause) {
        error = errorDisplayMessage(cause, m) ?? m(msg`Could not read '${{ name }}'.`);
      }
    }
    if (exceededAttachmentLimit) {
      error = m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
      );
    }
    return { files: attachments, error };
  } finally {
    await removePickerCacheFiles(stagedUris);
  }
}

async function loadImagePicker() {
  try {
    return await import("expo-image-picker");
  } catch (error) {
    throw new Error((await getMessages())(msg("The photo library is unavailable right now.")), {
      cause: error,
    });
  }
}

export type ComposerMediaSource =
  | "library"
  | { readonly captureMedia: (maxVideoBytes: number) => Promise<ImagePickerResult | null> }
  | { readonly sheetItems: ReadonlyArray<PickedSheetItem> };

function directoryUriOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null && "uri" in value) {
    const uri = (value as { readonly uri?: unknown }).uri;
    return typeof uri === "string" ? uri : undefined;
  }
  return undefined;
}

export async function removeTemporaryCapture(uri: string) {
  try {
    const { File, Paths } = await import("expo-file-system");
    if (!isTemporaryCaptureFile(uri, directoryUriOf(Paths.cache), directoryUriOf(Paths.document))) {
      return;
    }
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch (error) {
    console.warn("[composer-attachments] could not remove temporary capture", error);
  }
}

export async function pickComposerImages(input: {
  readonly existingCount: number;
  readonly source?: ComposerMediaSource;
  readonly resizeImages?: boolean;
}): Promise<{
  readonly images: ReadonlyArray<DraftComposerImageAttachment>;
  readonly error: string | null;
}> {
  const result = await pickComposerMedia(input);
  return {
    images: result.attachments.filter((attachment) => attachment.type === "image"),
    error: result.error,
  };
}

export async function pickComposerMedia(input: {
  readonly source?: ComposerMediaSource;
  readonly existingCount: number;
  readonly maxVideoBytes?: number;
  readonly countAccepted?: CountAccepted;
  readonly acceptSelection?: () => boolean;
  readonly resizeImages?: boolean;
}): Promise<{
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly error: string | null;
}> {
  const m = await getMessages();
  const remainingSlots = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  if (remainingSlots <= 0) {
    return {
      attachments: [],
      error: m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
      ),
    };
  }

  const source = input.source ?? "library";
  if (typeof source === "object" && "sheetItems" in source) {
    return await prepareSheetAttachments(
      source.sheetItems,
      remainingSlots,
      input.maxVideoBytes,
      input.resizeImages,
      input.acceptSelection,
    );
  }
  // Android pickers report background state; guard against deferred restarts mid-pick.
  const endHandoff = beginForegroundHandoff();
  let result: ImagePickerResult | null;
  try {
    if (source !== "library") {
      result = await source.captureMedia(clampFileAttachmentUploadBytes(input.maxVideoBytes ?? 0));
    } else {
      const imagePicker = await loadImagePicker();
      result = await imagePicker.launchImageLibraryAsync({
        mediaTypes: input.maxVideoBytes === undefined ? ["images"] : ["images", "videos"],
        allowsMultipleSelection: true,
        selectionLimit: remainingSlots,
        // Base64 makes iOS decode all full-size photos and stalls JS with large strings; read bytes only as needed.
        base64: false,
        quality: 1,
        shouldDownloadFromNetwork: true,
      });
    }
  } catch (error) {
    return {
      attachments: [],
      error:
        source !== "library"
          ? m(msg("Could not open the camera."))
          : (errorDisplayMessage(error, m) ?? m(msg("Could not open the photo library."))),
    };
  } finally {
    endHandoff();
  }

  if (!result || result.canceled) return { attachments: [], error: null };
  try {
    if (input.acceptSelection?.() === false) return { attachments: [], error: null };
    return await prepareComposerMedia(
      result.assets,
      remainingSlots,
      input.maxVideoBytes,
      input.resizeImages,
      input.countAccepted,
    );
  } finally {
    if (source !== "library") {
      for (const asset of result.assets) await removeTemporaryCapture(asset.uri);
    } else {
      await removePickerCacheFiles(result.assets.map((asset) => asset.uri));
    }
  }
}

async function prepareSheetAttachments(
  items: ReadonlyArray<PickedSheetItem>,
  remainingSlots: number,
  maxFileBytes: number | undefined,
  resizeImages: boolean | undefined,
  acceptSelection?: () => boolean,
): Promise<{
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly error: string | null;
}> {
  const cleanupTemporaryUris = items
    .filter((item) => item.cleanupTemporary === true)
    .map((item) => item.uri);
  const cleanupPickerCacheUris = items
    .filter((item) => item.cleanupPickerCache === true)
    .map((item) => item.uri);
  try {
    if (acceptSelection?.() === false || items.length === 0) {
      return { attachments: [], error: null };
    }
    const m = await getMessages();
    const attachments: DraftComposerAttachment[] = [];
    let error: string | null = null;
    const mediaAssets: NonNullable<ImagePickerResult["assets"]> = [];
    const documentItems: PickedSheetItem[] = [];

    for (const item of items) {
      if (item.kind === "document") {
        documentItems.push(item);
      } else {
        mediaAssets.push({
          uri: item.uri,
          width: item.width ?? 0,
          height: item.height ?? 0,
          type: item.kind === "video" ? "video" : "image",
          mimeType: item.mimeType,
          fileName: item.name,
          fileSize: item.size > 0 ? item.size : undefined,
        });
      }
    }

    if (mediaAssets.length > 0) {
      const prepared = await prepareComposerMedia(
        mediaAssets,
        remainingSlots,
        maxFileBytes,
        resizeImages,
        undefined,
      );
      attachments.push(...prepared.attachments);
      if (prepared.error) error = prepared.error;
    }

    if (documentItems.length > 0) {
      const maxBytes =
        maxFileBytes === undefined ? undefined : clampFileAttachmentUploadBytes(maxFileBytes);
      for (const doc of documentItems) {
        if (attachments.length >= remainingSlots) {
          error = m(
            msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
          );
          break;
        }
        const name = doc.name.trim().length > 0 ? doc.name : "file";
        try {
          const detectedImageMime = imageMimeType({ name, mimeType: doc.mimeType });
          if (detectedImageMime !== null && doc.size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
            const prepared = await prepareComposerMedia(
              [
                {
                  uri: doc.uri,
                  width: doc.width ?? 0,
                  height: doc.height ?? 0,
                  type: "image",
                  mimeType: detectedImageMime,
                  fileName: name,
                  fileSize: doc.size > 0 ? doc.size : undefined,
                },
              ],
              remainingSlots - attachments.length,
              maxFileBytes,
              resizeImages,
              undefined,
            );
            attachments.push(...prepared.attachments);
            if (prepared.error) error = prepared.error;
            continue;
          }
          if (maxBytes === undefined) {
            error = m(msg("This server does not support file attachments."));
            continue;
          }
          attachments.push(
            await createComposerFileAttachment({
              uri: doc.uri,
              name,
              mimeType: doc.mimeType || "application/octet-stream",
              sizeBytes: doc.size > 0 ? doc.size : null,
              maxBytes,
            }),
          );
        } catch (cause) {
          error = errorDisplayMessage(cause, m) ?? m(msg`Could not read '${{ name }}'.`);
        }
      }
    }

    return { attachments, error };
  } finally {
    await removePickerCacheFiles(cleanupPickerCacheUris);
    for (const uri of cleanupTemporaryUris) {
      await removeTemporaryCapture(uri);
    }
  }
}

async function prepareComposerMedia(
  assets: NonNullable<ImagePickerResult["assets"]>,
  remainingSlots: number,
  maxVideoBytes: number | undefined,
  resizeImages: boolean | undefined,
  countAccepted: CountAccepted | undefined,
) {
  const m = await getMessages();
  const attachments: DraftComposerAttachment[] = [];
  let error: string | null = null;

  for (const asset of assets) {
    if ((countAccepted?.(attachments) ?? attachments.length) >= remainingSlots) {
      error = m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
      );
      break;
    }
    const mimeType = asset.mimeType?.toLowerCase();
    const assetName = asset.fileName?.trim() ?? "";
    const inferredVideoMime = videoMimeType({
      name: assetName || asset.uri,
      mimeType: mimeType ?? "",
    });
    if (asset.type === "video" || mimeType?.startsWith("video/") || inferredVideoMime !== null) {
      if (maxVideoBytes === undefined) {
        error = m(msg("Video attachments are unavailable here."));
        continue;
      }
      try {
        const { File } = await import("expo-file-system");
        const file = new File(asset.uri);
        const name = assetName || file.name || "video";
        const resolvedMime =
          inferredVideoMime ??
          videoMimeType({ name, mimeType: mimeType || file.type || "" }) ??
          (mimeType || file.type || "application/octet-stream");
        attachments.push(
          await createComposerFileAttachment({
            uri: asset.uri,
            name,
            mimeType: resolvedMime,
            sizeBytes: asset.fileSize ?? null,
            maxBytes: clampFileAttachmentUploadBytes(maxVideoBytes),
          }),
        );
      } catch (cause) {
        error =
          errorDisplayMessage(cause, m) ??
          m(msg`Could not read '${{ name: asset.fileName ?? "video" }}'.`);
      }
      continue;
    }
    if (asset.type !== "image" && !mimeType?.startsWith("image/")) {
      error = m(msg`Unsupported file type for '${{ name: asset.fileName ?? "image" }}'.`);
      continue;
    }

    const name = asset.fileName?.trim() || "image";
    // Android content streams can exceed their reported size; measure the file before loading bytes into JS.
    let sourceBytes: number | null = null;
    try {
      const { File } = await import("expo-file-system");
      sourceBytes = new File(asset.uri).size;
    } catch {
      sourceBytes = null;
    }
    // Pass through supported, under-cap originals unchanged to preserve transparency and animation.
    const originalMimeType =
      mimeType !== undefined &&
      isProviderSendTurnSupportedImageMimeType(mimeType) &&
      sourceBytes !== null &&
      sourceBytes > 0 &&
      sourceBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
        ? mimeType
        : null;

    let image: { sizeBytes: number; mimeType: string; name: string; uri: string };
    try {
      if (originalMimeType !== null) {
        const fitted = await fitComposerImageFile({
          uri: asset.uri,
          mimeType: originalMimeType,
          resize: resizeImages,
        });
        image = {
          sizeBytes: fitted?.sizeBytes ?? sourceBytes!,
          mimeType: originalMimeType,
          name,
          uri: fitted?.uri ?? asset.uri,
        };
      } else {
        const rendered = await renderPhotoFile(asset.uri, "jpeg", {
          resize: resizeImages,
        });
        image = {
          sizeBytes: rendered.sizeBytes,
          mimeType: "image/jpeg",
          name: /\.jpe?g$/i.test(name) ? name : `${name.replace(/\.[^.]+$/, "")}.jpg`,
          uri: rendered.uri,
        };
      }
    } catch {
      error = m(msg`Failed to read '${{ name }}'.`);
      continue;
    }

    try {
      if (image.sizeBytes <= 0 || image.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        error = m(msg`'${{ name }}' exceeds the 10 MB attachment limit.`);
        continue;
      }
      const fileUri = await persistComposerAttachmentFile(
        image.uri,
        image.name,
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      );
      attachments.push(
        await ownedComposerImageAttachment({ fileUri, name: image.name, mimeType: image.mimeType }),
      );
    } catch (cause) {
      error = errorDisplayMessage(cause, m) ?? m(msg`Failed to read '${{ name }}'.`);
    } finally {
      if (image.uri !== asset.uri) await removeTemporaryCapture(image.uri);
    }
  }

  return {
    attachments,
    error,
  };
}

function mimeTypeFromUri(uri: string): string {
  const ext = uri.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "heic":
      return "image/heic";
    default:
      return "image/png";
  }
}

function isOwnedPastedImageUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") {
      return false;
    }
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.at(-2) === OWNED_PASTED_IMAGE_DIRECTORY;
  } catch {
    return false;
  }
}

const PASTED_FILE_NAME = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}-(.+)$/is;

/** iOS stages a pasted document as `<uuid>-<name>` and a pasted image as `<uuid>.<extension>`. */
function pastedFileName(uri: string): string | null {
  if (!isOwnedPastedImageUri(uri)) return null;
  const fileName = decodeURIComponent(new URL(uri).pathname.split("/").at(-1) ?? "");
  return PASTED_FILE_NAME.exec(fileName)?.[1] ?? null;
}

export function isPastedFileUri(uri: string): boolean {
  return pastedFileName(uri) !== null;
}

export async function convertPastedFilesToAttachments(input: {
  readonly uris: ReadonlyArray<string>;
  /** Undefined when the server takes no file attachments. */
  readonly maxBytes: number | undefined;
}): Promise<{
  readonly attachments: ReadonlyArray<DraftComposerFileAttachment>;
  readonly error: string | null;
}> {
  const m = await getMessages();
  const { File } = await import("expo-file-system");
  const attachments: DraftComposerFileAttachment[] = [];
  let error: string | null = null;
  for (const uri of input.uris) {
    const file = new File(uri);
    const name = pastedFileName(uri) ?? file.name;
    try {
      if (input.maxBytes === undefined) {
        throw new Error(m(msg("This server does not support file attachments.")));
      }
      attachments.push(
        await createComposerFileAttachment({
          uri,
          name,
          mimeType: file.type || "application/octet-stream",
          sizeBytes: null,
          maxBytes: clampFileAttachmentUploadBytes(input.maxBytes),
        }),
      );
    } catch (cause) {
      error = errorDisplayMessage(cause, m) ?? m(msg`Could not read '${{ name }}'.`);
    } finally {
      try {
        if (file.exists) file.delete();
      } catch (cause) {
        console.warn("[composer-attachments] could not remove a pasted file", cause);
      }
    }
  }
  return { attachments, error };
}

/** Leave out existingCount when the draft store caps after its duplicate check. */
export async function convertPastedImagesToAttachments(input: {
  readonly uris: ReadonlyArray<string>;
  readonly existingCount?: number;
  readonly previewNames?: ReadonlyArray<string>;
  readonly resizeImages?: boolean;
}): Promise<{
  readonly attachments: ReadonlyArray<DraftComposerImageAttachment>;
  readonly error: string | null;
}> {
  const m = await getMessages();
  const { File } = await import("expo-file-system");
  const remainingSlots =
    input.existingCount === undefined
      ? Number.POSITIVE_INFINITY
      : PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  const attachments: DraftComposerImageAttachment[] = [];
  let error: string | null = null;

  for (const [index, uri] of input.uris.entries()) {
    const temporaryUris = isOwnedPastedImageUri(uri) ? [uri] : [];
    try {
      if (index >= Math.max(0, remainingSlots)) {
        continue;
      }
      const file = new File(uri);
      const reportedMimeType = file.type;
      const originalName = input.previewNames?.[index];
      const previewBase64 = originalName === undefined ? undefined : await file.base64();
      const sourceMimeType =
        previewBase64 !== undefined
          ? (imageMimeTypeFromBytes(
              Uint8Array.from(atob(previewBase64.slice(0, 16)), (byte) => byte.charCodeAt(0)),
            ) ?? "image/*")
          : reportedMimeType?.startsWith("image/")
            ? reportedMimeType
            : mimeTypeFromUri(uri);
      let mimeType = isProviderSendTurnSupportedImageMimeType(sourceMimeType)
        ? sourceMimeType
        : "image/jpeg";
      const rendered =
        mimeType === sourceMimeType
          ? null
          : await renderPhoto(uri, "jpeg", { resize: input.resizeImages });
      const pastedBase64 = rendered?.base64 ?? previewBase64 ?? (await file.base64());
      const fitted =
        rendered ??
        (await fitComposerImage({
          uri,
          mimeType,
          base64: pastedBase64,
          resize: input.resizeImages,
        }));
      if (fitted !== null) {
        temporaryUris.push(fitted.uri);
      }
      let base64 = fitted?.base64 ?? pastedBase64;
      let sourceUri = fitted?.uri ?? uri;
      if (
        rendered === null &&
        estimateBase64ByteSize(base64) > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      ) {
        const jpeg = await renderPhoto(uri, "jpeg", { resize: input.resizeImages });
        temporaryUris.push(jpeg.uri);
        mimeType = "image/jpeg";
        base64 = jpeg.base64;
        sourceUri = jpeg.uri;
      }
      const sizeBytes = estimateBase64ByteSize(base64);
      if (sizeBytes <= 0 || sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        error =
          sizeBytes > 0
            ? m(msg("A pasted image exceeds the 10 MB attachment limit."))
            : m(msg("Could not read a pasted image."));
        continue;
      }
      const extension = mimeType.split("/")[1] ?? "png";
      const name = originalName
        ? mimeType === sourceMimeType
          ? originalName
          : `${originalName.replace(/\.[^.]+$/, "")}.${extension}`
        : `pasted-image.${extension}`;
      const { CryptoDigestAlgorithm, digestStringAsync } = await import("expo-crypto");
      const contentDigest = await digestStringAsync(CryptoDigestAlgorithm.SHA256, base64);
      const fileUri = await persistComposerAttachmentFile(
        sourceUri,
        name,
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      );
      attachments.push(
        await ownedComposerImageAttachment({ fileUri, name, mimeType, contentDigest }),
      );
    } catch (cause) {
      console.warn("Failed to read pasted image", uri, cause);
      error = m(msg("Could not read a pasted image."));
    } finally {
      for (const temporaryUri of temporaryUris) {
        try {
          const file = new File(temporaryUri);
          if (file.exists) {
            file.delete();
          }
        } catch (error) {
          console.warn("Failed to remove temporary pasted image", temporaryUri, error);
        }
      }
    }
  }

  return { attachments, error };
}
