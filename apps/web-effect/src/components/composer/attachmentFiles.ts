import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import {
  pastedTextDisposition,
  wouldTextPasteExceedLimit,
} from "@t3tools/client-runtime/text-paste";
import { isSvgAttachment } from "@t3tools/shared/image";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { videoMimeType } from "@t3tools/shared/video";

import { isHeicImageFile } from "../../lib/imageCompression.ts";

const IMAGE_MIME_TYPE_BY_EXTENSION = new Map([
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);

/**
 * Some sources (drags from other apps, files piped through a shell) hand over a
 * `File` with an empty or generic MIME type.
 */
function inferImageMimeTypeForUnknownFile(file: Pick<File, "name" | "type">): string | null {
  const mimeType = file.type.toLowerCase();
  if (mimeType !== "" && mimeType !== "application/octet-stream") return null;
  const dotIndex = file.name.lastIndexOf(".");
  if (dotIndex <= 0) return null;
  return IMAGE_MIME_TYPE_BY_EXTENSION.get(file.name.slice(dotIndex + 1).toLowerCase()) ?? null;
}

function isDngFile(file: Pick<File, "name" | "type">): boolean {
  const mimeType = file.type.split(";", 1)[0]?.trim().toLowerCase();
  return (
    file.name.toLowerCase().endsWith(".dng") ||
    mimeType === "image/dng" ||
    mimeType === "image/x-dng" ||
    mimeType === "image/x-adobe-dng"
  );
}

export type ComposerAttachmentFileKind = "image" | "file" | "unsupported-image";

/** apps/web's classifyComposerAttachmentFile. */
export function classifyComposerAttachmentFile(
  file: Pick<File, "name" | "type">,
): ComposerAttachmentFileKind {
  if (isSvgAttachment({ name: file.name, mimeType: file.type })) return "file";
  if (isDngFile(file)) return "file";
  if (isHeicImageFile(file)) return "image";
  if (inferImageMimeTypeForUnknownFile(file)) return "image";
  if (!file.type.toLowerCase().startsWith("image/")) return "file";
  if (isProviderSendTurnSupportedImageMimeType(file.type)) return "image";
  // These can be previewed as files, but providers must not receive them as images.
  return isWorkspaceImagePreviewPath(file.name) ? "file" : "unsupported-image";
}

/** apps/web's composerFileAttachmentMimeType: downstream image detection reads the MIME type. */
export function composerFileAttachmentMimeType(file: Pick<File, "name" | "type">): string {
  if (isDngFile(file)) return "image/x-adobe-dng";
  if (isSvgAttachment({ name: file.name, mimeType: file.type })) return "image/svg+xml";
  return (
    videoMimeType({ name: file.name, mimeType: file.type }) ??
    (file.type || "application/octet-stream")
  );
}

/**
 * apps/web's classifyComposerAttachmentFile and normalizeComposerImageFileMimeType: the image a
 * provider can take, with the MIME type its name implies, or null for a file that stays a file.
 */
export function composerImageFile(file: File): File | null {
  if (classifyComposerAttachmentFile(file) !== "image") return null;
  if (isHeicImageFile(file)) return file;
  const inferred = inferImageMimeTypeForUnknownFile(file);
  return inferred
    ? new File([file], file.name, { type: inferred, lastModified: file.lastModified })
    : file;
}

/**
 * apps/web's fileAttachmentStagingLimit: the largest file the server takes, or null when it takes
 * none. Until the server is known the app's own ceiling applies.
 */
export function fileAttachmentStagingLimit(
  maxUploadBytes: number | null | undefined,
): number | null {
  if (maxUploadBytes === undefined) return PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  return maxUploadBytes === null ? null : clampFileAttachmentUploadBytes(maxUploadBytes);
}

/**
 * A browser's Copy Image puts only an <img> in text/html; a chat message (QQ, WeChat) puts its text
 * beside the <img>; rich text sources (Word, Pages) put only the text there.
 */
export function clipboardHtmlImageContent(html: string): "only-image" | "image-and-text" | "none" {
  if (html.length === 0) return "none";
  const body = new DOMParser().parseFromString(html, "text/html").body;
  if (body.querySelector("img") === null) return "none";
  return (body.textContent ?? "").trim().length === 0 ? "only-image" : "image-and-text";
}

function isPastedImageFile(file: File): boolean {
  const classification = classifyComposerAttachmentFile(file);
  return classification === "image" || classification === "unsupported-image";
}

/**
 * apps/web's clipboardImageNotReady. macOS Universal Clipboard fetches a photo from the phone on
 * demand, so a first paste can offer only an image Chromium cannot read yet: an item with no
 * file, or an empty file.
 */
export function clipboardImageNotReady(input: {
  readonly types: ReadonlyArray<string>;
  readonly files: ReadonlyArray<File>;
  readonly folders: ReadonlyArray<File>;
  readonly unreadyImages: number;
}): boolean {
  // Text, HTML and links beside the image paste as usual.
  if (input.types.some((type) => type !== "Files") || input.folders.length > 0) return false;
  if (input.files.length === 0) return input.unreadyImages > 0;
  return input.files.every(
    (file) => file.size === 0 && classifyComposerAttachmentFile(file) === "image",
  );
}

/** The images of a message copied with its text: they attach while the text pastes as text. */
export function imagesToAttachBesidePastedText(input: {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly bypassAutoAttachment?: boolean;
  readonly htmlHasImageAndText: boolean;
}): File[] {
  if (input.bypassAutoAttachment || input.plainText.length === 0 || !input.htmlHasImageAndText) {
    return [];
  }
  return input.files.filter(isPastedImageFile);
}

/** apps/web's shouldHandleComposerAttachmentPaste: whether a paste attaches its files, not its text. */
export function shouldHandleComposerAttachmentPaste(input: {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly bypassAutoAttachment?: boolean;
  readonly htmlIsOnlyImage?: boolean;
}): boolean {
  // Paste as Text keeps the text even when the source also put an image of it on the clipboard.
  if (input.bypassAutoAttachment && input.plainText.length > 0) return false;
  if (
    input.files.some(
      (file) => isDngFile(file) || isSvgAttachment({ name: file.name, mimeType: file.type }),
    )
  ) {
    return true;
  }
  const hasImage = input.files.some(isPastedImageFile);
  if (input.plainText.length === 0) {
    return hasImage || input.files.some((file) => classifyComposerAttachmentFile(file) === "file");
  }
  // Rich text sources (Word, Pages) add a picture of the text. Copy Image adds the image URL as
  // text beside an <img>, and a Finder copy adds the file names.
  const lines = input.plainText.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return hasImage;
  const names = new Set(input.files.map((file) => file.name));
  if (lines.every((line) => names.has(line))) return true;
  return hasImage && input.htmlIsOnlyImage === true;
}

/** apps/web's composerImageDedupKey: a draft drops only a byte-for-byte repeat of an image. */
export function imageDedupKey(file: File, bytes: Uint8Array): string {
  // cyrb53, synchronous: crypto.subtle is missing on plain-http remote origins.
  let first = 0xdeadbeef;
  let second = 0x41c6ce57;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    first = Math.imul(first ^ byte, 2654435761);
    second = Math.imul(second ^ byte, 1597334677);
  }
  first = Math.imul(first ^ (first >>> 16), 2246822507);
  first ^= Math.imul(second ^ (second >>> 13), 3266489909);
  second = Math.imul(second ^ (second >>> 16), 2246822507);
  second ^= Math.imul(first ^ (first >>> 13), 3266489909);
  return `${file.type}\u0000${file.size}\u0000${file.name}\u0000${second >>> 0}:${first >>> 0}`;
}

export type PasteDecision = "inline" | "attach" | "too-large-for-message" | "too-large-to-attach";

const textEncoder = new TextEncoder();

/**
 * apps/web's foldPastedText decision: long text, or text that would push the prompt past its
 * limit, attaches as a file when the draft can take one; text that can't fit either way is
 * refused. `attachLimit` is null when the draft can take no file.
 */
export function pasteDecision(input: {
  readonly text: string;
  readonly asText: boolean;
  readonly valueLength: number;
  readonly selection: { readonly start: number; readonly end: number };
  readonly attachLimit: number | null;
}): PasteDecision {
  const wouldExceedInputLimit = wouldTextPasteExceedLimit({
    valueLength: input.valueLength,
    selection: input.selection,
    textLength: input.text.length,
    maxLength: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  });
  const disposition = pastedTextDisposition({
    text: input.text,
    bypassAutoAttachment: input.asText,
    wouldExceedInputLimit,
    canAttach: true,
  });
  if (disposition !== "attachment") return "inline";
  if (input.attachLimit === null) return wouldExceedInputLimit ? "too-large-for-message" : "inline";
  if (textEncoder.encode(input.text).byteLength > input.attachLimit) {
    return wouldExceedInputLimit ? "too-large-to-attach" : "inline";
  }
  return "attach";
}
