import type { ChatFileAttachment } from "@t3tools/contracts";
import type { Directory, File } from "expo-file-system";
import type { SharingOptions } from "expo-sharing";
import { type M, getMessages, msg } from "gt-react-native";

import { beginForegroundHandoff } from "./foreground-handoff";
import { uuidv4 } from "./uuid";

const ATTACHMENT_DOWNLOAD_DIRECTORY = "t3-attachment-downloads";
const DOWNLOAD_RETENTION_MS = 24 * 60 * 60_000;
const DOWNLOAD_DIRECTORY_NAME = /^(\d+)-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const REUSABLE_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const activeDirectories = new Set<string>();

interface CachedDirectory {
  readonly directory: Directory;
  readonly file: File;
  holders: number;
  /** Another app may still be reading it, so only the retention sweep removes it. */
  shared: boolean;
  reuseKey?: string;
  bytes: number;
}

// Complete downloads of host files, least recently used first.
const reusableDownloads = new Map<string, CachedDirectory>();

// The host signs a new URL for every action; its file revision is what says the bytes are the same.
function reusableDownloadKey(input: {
  readonly url: string;
  readonly attachment: AttachmentFileMetadata;
  readonly fileRevision?: string | undefined;
}): string | undefined {
  const assetPath = input.url.indexOf("/api/assets/");
  return input.fileRevision === undefined || assetPath < 0
    ? undefined
    : JSON.stringify([
        input.url.slice(0, assetPath),
        input.fileRevision,
        input.attachment.name,
        input.attachment.mimeType,
      ]);
}

function releaseCachedDirectory(cached: CachedDirectory): void {
  if (cached.holders > 0) return;
  activeDirectories.delete(cached.directory.uri);
  const reusable =
    cached.reuseKey !== undefined && reusableDownloads.get(cached.reuseKey) === cached;
  if (!cached.shared && !reusable) removeDownloadDirectory(cached.directory);
}

function keepReusableDownload(reuseKey: string, cached: CachedDirectory): void {
  const replaced = reusableDownloads.get(reuseKey);
  reusableDownloads.delete(reuseKey);
  cached.reuseKey = reuseKey;
  cached.bytes = cached.file.size ?? 0;
  reusableDownloads.set(reuseKey, cached);
  if (replaced) releaseCachedDirectory(replaced);
  let total = 0;
  for (const kept of reusableDownloads.values()) total += kept.bytes;
  // The newest download stays whatever its size, so repeating an action on it never transfers twice.
  for (const [key, kept] of reusableDownloads) {
    if (total <= REUSABLE_DOWNLOAD_BYTES || kept === cached) break;
    reusableDownloads.delete(key);
    total -= kept.bytes;
    releaseCachedDirectory(kept);
  }
}

function reusableDownload(reuseKey: string): CachedDirectory | null {
  const kept = reusableDownloads.get(reuseKey);
  if (!kept) return null;
  reusableDownloads.delete(reuseKey);
  // The OS can reclaim cache files at any time.
  if (!kept.file.exists) {
    releaseCachedDirectory(kept);
    return null;
  }
  reusableDownloads.set(reuseKey, kept);
  return kept;
}

const EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/3gpp": ".3gp",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "application/pdf": ".pdf",
};

function downloadFileName(name: string, mimeType?: string): string {
  const basename = name.split(/[\\/]/).at(-1) ?? "";
  const sanitized = Array.from(basename, (character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint < 32 ||
      (codePoint >= 127 && codePoint <= 159) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ? "_"
      : character;
  })
    .join("")
    .trim();
  const baseName = !sanitized || /^\.+$/.test(sanitized) ? "attachment" : sanitized;
  const extensionMatch = /\.[a-z0-9]{1,16}$/i.exec(baseName);
  const hasExtension = extensionMatch !== null && extensionMatch.index > 0;
  const baseMimeType = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  // iOS Photos and the share sheet inspect the file URL extension to recognize video containers.
  const fallbackExtension = hasExtension ? "" : (EXTENSION_BY_MIME_TYPE[baseMimeType] ?? "");
  const resolved = `${baseName}${fallbackExtension}`;
  const encoder = new TextEncoder();
  if (encoder.encode(resolved).byteLength <= 255) {
    return resolved;
  }
  const extension = hasExtension ? extensionMatch[0] : fallbackExtension;
  const stem = hasExtension ? baseName.slice(0, -extension.length) : baseName;
  let remainingBytes = 255 - encoder.encode(extension).byteLength;
  let shortStem = "";
  for (const character of stem) {
    const bytes = encoder.encode(character).byteLength;
    if (bytes > remainingBytes) break;
    shortStem += character;
    remainingBytes -= bytes;
  }
  return `${shortStem || "attachment"}${extension}`;
}

function removeDownloadDirectory(directory: Directory): void {
  try {
    if (directory.exists) {
      directory.delete();
    }
  } catch (error) {
    console.warn("[attachment-downloads] could not remove a cached file", error);
  }
}

type AttachmentFileMetadata = Pick<ChatFileAttachment, "name" | "mimeType">;

export interface AttachmentPreviewFile {
  readonly uri: string;
  readonly share: (signal: AbortSignal, sourceIdentifier?: string) => Promise<void>;
  readonly dispose: () => void;
}

async function availableSharing(signal: AbortSignal) {
  if (signal.aborted) return null;
  const Sharing = await import("expo-sharing");
  const canShare = await Sharing.isAvailableAsync();
  if (signal.aborted) return null;
  if (!canShare) {
    throw new Error(
      (await getMessages())(msg("Saving and sharing files is unavailable on this device.")),
    );
  }
  return Sharing;
}

async function createCachedDirectory(attachment: AttachmentFileMetadata): Promise<CachedDirectory> {
  const { Directory, File, Paths } = await import("expo-file-system");
  const cache = new Directory(Paths.cache, ATTACHMENT_DOWNLOAD_DIRECTORY);
  cache.create({ idempotent: true, intermediates: true });
  const now = Date.now();
  try {
    for (const entry of cache.list()) {
      const match = DOWNLOAD_DIRECTORY_NAME.exec(entry.name);
      if (
        entry instanceof Directory &&
        match &&
        Number(match[1]) < now - DOWNLOAD_RETENTION_MS &&
        !activeDirectories.has(entry.uri)
      ) {
        removeDownloadDirectory(entry);
      }
    }
  } catch (error) {
    console.warn("[attachment-downloads] could not inspect cached files", error);
  }

  const directory = new Directory(cache, `${now}-${uuidv4()}`);
  directory.create();
  try {
    const file = new File(directory, downloadFileName(attachment.name, attachment.mimeType));
    return { directory, file, holders: 0, shared: false, bytes: 0 };
  } catch (error) {
    removeDownloadDirectory(directory);
    throw error;
  }
}

function holdCachedFile(cached: CachedDirectory, attachment: AttachmentFileMetadata) {
  const { file } = cached;
  cached.holders += 1;
  activeDirectories.add(cached.directory.uri);
  let disposed = false;
  let sharing = false;
  let released = false;
  const release = () => {
    if (!disposed || sharing || released) return;
    released = true;
    cached.holders -= 1;
    releaseCachedDirectory(cached);
  };
  const preview: AttachmentPreviewFile = {
    uri: file.uri,
    dispose: () => {
      disposed = true;
      release();
    },
    share: async (signal, sourceIdentifier) => {
      if (disposed || sharing || signal.aborted) return;
      sharing = true;
      try {
        const Sharing = await availableSharing(signal);
        if (Sharing === null || disposed) return;
        const endHandoff = beginForegroundHandoff();
        try {
          const options: SharingOptions = {
            mimeType: attachment.mimeType.split(";", 1)[0]?.trim() || "application/octet-stream",
            dialogTitle: attachment.name,
          };
          if (sourceIdentifier) {
            const { shareFileFromSource } = await import("./shareFileFromSource");
            if (signal.aborted || disposed) return;
            await shareFileFromSource(file.uri, options, sourceIdentifier);
          } else {
            await Sharing.shareAsync(file.uri, options);
          }
          // A receiver can still be reading after Android's chooser returns.
          cached.shared = true;
        } catch (cause) {
          if (!signal.aborted) {
            throw new Error(
              (await getMessages())(msg("Could not open the share sheet. Try again.")),
              { cause },
            );
          }
        } finally {
          endHandoff();
        }
      } finally {
        sharing = false;
        release();
      }
    },
  };
  return {
    file,
    preview,
    retainAfterHandoff: () => {
      cached.shared = true;
    },
  };
}

async function createCachedAttachmentFile(attachment: AttachmentFileMetadata) {
  return holdCachedFile(await createCachedDirectory(attachment), attachment);
}

export function nativeViewerErrorMessage(cause: unknown, m: M): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return /ActivityNotFound|cannot be previewed/i.test(text)
    ? m(msg("No app on this device can show this format. Save or share it to open it elsewhere."))
    : m(msg("The file could not be opened. Check the connection and try again."));
}

export async function openAttachmentInViewer(input: {
  readonly uri: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { File } = await import("expo-file-system");
  const { requireNativeModule } = await import("expo");
  if (input.signal.aborted) return;
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    if (/^(file|content):/.test(input.uri)) {
      await new File(input.uri).copy(cached.file);
    } else {
      await File.downloadFileAsync(input.uri, cached.file, { signal: input.signal });
    }
    if (input.signal.aborted) return;
    const endHandoff = beginForegroundHandoff();
    try {
      await requireNativeModule<{ openFile(uri: string, mimeType: string): Promise<void> }>(
        "T3NativeControls",
      ).openFile(
        cached.file.uri,
        input.attachment.mimeType.split(";", 1)[0]?.trim() || "application/octet-stream",
      );
      cached.retainAfterHandoff();
    } finally {
      endHandoff();
    }
  } finally {
    cached.preview.dispose();
  }
}

/**
 * The caller owns this cached file until disposal, unless it has been shared with another app.
 * With the host's `fileRevision`, a complete copy is kept and handed out again while it matches.
 */
export async function downloadAttachmentForPreview(input: {
  readonly url: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
  readonly allowInlineImage?: boolean;
  readonly fileRevision?: string | undefined;
}): Promise<AttachmentPreviewFile | null> {
  if (input.signal.aborted) return null;
  const { File } = await import("expo-file-system");
  const reuseKey = reusableDownloadKey(input);
  const kept = reuseKey === undefined ? null : reusableDownload(reuseKey);
  if (kept) return holdCachedFile(kept, input.attachment).preview;
  const directory = await createCachedDirectory(input.attachment);
  const cached = holdCachedFile(directory, input.attachment);
  try {
    if (input.signal.aborted) {
      cached.preview.dispose();
      return null;
    }
    const inline = input.allowInlineImage && /^data:image\/([^,]+),([^#]*)/i.exec(input.url);
    if (inline) {
      const [, header = "", payload = ""] = inline;
      cached.file.create();
      if (/;\s*base64\s*$/i.test(header)) {
        await cached.file.write(decodeURIComponent(payload), { encoding: "base64" });
      } else {
        const encoder = new TextEncoder();
        const bytes = payload
          .split(/(%[\da-f]{2})/i)
          .flatMap((part) =>
            /^%[\da-f]{2}$/i.test(part)
              ? [Number.parseInt(part.slice(1), 16)]
              : [...encoder.encode(part)],
          );
        await cached.file.write(Uint8Array.from(bytes));
      }
    } else {
      await File.downloadFileAsync(input.url, cached.file, { signal: input.signal });
    }
    if (input.signal.aborted) {
      cached.preview.dispose();
      return null;
    }
    if (reuseKey !== undefined && !inline) keepReusableDownload(reuseKey, directory);
    return cached.preview;
  } catch (cause) {
    // Android may leave a partial file after a failed or interrupted request.
    cached.preview.dispose();
    if (input.signal.aborted) return null;
    throw new Error(
      (await getMessages())(
        msg("Could not download the attachment. Check the connection and try again."),
      ),
      {
        cause,
      },
    );
  }
}

export async function downloadAndShareAttachment(input: {
  readonly url: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
  readonly sourceIdentifier?: string;
  readonly fileRevision?: string | undefined;
}): Promise<void> {
  if ((await availableSharing(input.signal)) === null) return;
  const file = await downloadAttachmentForPreview(input);
  if (file === null) return;
  try {
    await file.share(input.signal, input.sourceIdentifier);
  } finally {
    file.dispose();
  }
}

export async function shareLocalAttachment(input: {
  readonly uri: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
  readonly sourceIdentifier?: string;
}): Promise<void> {
  if ((await availableSharing(input.signal)) === null) return;
  const { File } = await import("expo-file-system");
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    if (input.signal.aborted) return;
    try {
      await new File(input.uri).copy(cached.file);
    } catch (cause) {
      if (input.signal.aborted) return;
      throw new Error((await getMessages())(msg("Could not prepare the attachment for sharing.")), {
        cause,
      });
    }
    if (!input.signal.aborted) {
      await cached.preview.share(input.signal, input.sourceIdentifier);
    }
  } finally {
    cached.preview.dispose();
  }
}

export async function writeGeneratedAttachmentFile(input: {
  readonly bytes: Uint8Array;
  readonly attachment: AttachmentFileMetadata;
}): Promise<AttachmentPreviewFile> {
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    await cached.file.write(input.bytes);
    return cached.preview;
  } catch (error) {
    cached.preview.dispose();
    throw error;
  }
}

export async function shareGeneratedAttachment(input: {
  readonly bytes: Uint8Array;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
}): Promise<boolean> {
  const sharing = await availableSharing(input.signal).catch(() => null);
  if (sharing === null) return false;
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    if (input.signal.aborted) return false;
    cached.file.write(input.bytes);
    await cached.preview.share(input.signal);
    return true;
  } finally {
    cached.preview.dispose();
  }
}
