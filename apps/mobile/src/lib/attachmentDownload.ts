import {
  ATTACHMENT_TRANSFER_CHUNK_BYTES,
  type AttachmentReadChunkResult,
  type ChatFileAttachment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Directory } from "expo-file-system";
import type { SharingOptions } from "expo-sharing";
import { msg, getMessages, type M } from "gt-react-native";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";

import { beginForegroundHandoff } from "./foreground-handoff";
import { uuidv4 } from "./uuid";

const ATTACHMENT_DOWNLOAD_DIRECTORY = "t3-attachment-downloads";
const DOWNLOAD_RETENTION_MS = 24 * 60 * 60_000;
const DOWNLOAD_DIRECTORY_NAME = /^(\d+)-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const activeDirectories = new Set<string>();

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
  const m = await getMessages();
  if (signal.aborted) return null;
  const Sharing = await import("expo-sharing");
  const canShare = await Sharing.isAvailableAsync();
  if (signal.aborted) return null;
  if (!canShare) {
    throw new Error(m(msg("Saving and sharing files is unavailable on this device.")));
  }
  return Sharing;
}

async function createCachedAttachmentFile(attachment: AttachmentFileMetadata) {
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
  let file: InstanceType<typeof File>;
  try {
    file = new File(directory, downloadFileName(attachment.name, attachment.mimeType));
  } catch (error) {
    removeDownloadDirectory(directory);
    throw error;
  }
  activeDirectories.add(directory.uri);
  let disposed = false;
  let shared = false;
  let sharing = false;
  const release = () => {
    if (!disposed || sharing) return;
    activeDirectories.delete(directory.uri);
    // A receiver can still be reading after Android's chooser returns.
    if (!shared) removeDownloadDirectory(directory);
  };
  const preview: AttachmentPreviewFile = {
    uri: file.uri,
    dispose: () => {
      disposed = true;
      release();
    },
    share: async (signal, sourceIdentifier) => {
      const m = await getMessages();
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
          shared = true;
        } catch (cause) {
          if (!signal.aborted) {
            throw new Error(m(msg("Could not open the share sheet. Try again.")), { cause });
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
      shared = true;
    },
  };
}

class AttachmentReadError extends Schema.TaggedError<
  AttachmentReadError,
  { readonly brand: unique symbol }
>()("AttachmentReadError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}
const cacheWriteError = (cause: unknown) =>
  new AttachmentReadError({
    ...translatableMessage(
      msg("Could not download the attachment. Check the connection and try again."),
    ),
    cause,
  });

/** The atom owns the file; interrupted and failed transfers never publish a partial URI. */
export const downloadNoiseFile = Effect.fn("MobileAsset.downloadNoiseFile")(function* <E>(
  name: string,
  read: (
    offset: number,
  ) => Effect.Effect<AttachmentReadChunkResult & { readonly revision?: string }, E>,
  expectedRevision?: string,
) {
  const cached = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => createCachedAttachmentFile({ name, mimeType: "application/octet-stream" }),
      catch: cacheWriteError,
    }),
    ({ preview }) => Effect.sync(preview.dispose),
  );
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { FileMode } = yield* Effect.promise(() => import("expo-file-system"));
      const handle = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            cached.file.create();
            return cached.file.open(FileMode.WriteOnly);
          },
          catch: cacheWriteError,
        }),
        (handle) => Effect.sync(() => handle.close()),
      );
      let offset = 0;
      let size: number | undefined;
      do {
        const { data, totalBytes, revision } = yield* read(offset);
        if (
          (expectedRevision !== undefined && revision !== expectedRevision) ||
          !Number.isSafeInteger(totalBytes) ||
          totalBytes < 0 ||
          (size !== undefined && totalBytes !== size) ||
          data.byteLength !== Math.min(ATTACHMENT_TRANSFER_CHUNK_BYTES, totalBytes - offset)
        ) {
          return yield* new AttachmentReadError({ message: "Invalid attachment chunk." });
        }
        size = totalBytes;
        if (data.byteLength > 0) {
          // The native write must finish before interruption can close its descriptor.
          yield* Effect.uninterruptible(
            Effect.tryPromise({ try: () => handle.writeBytes(data), catch: cacheWriteError }),
          );
        }
        offset += data.byteLength;
      } while (offset < size);
    }),
  ).pipe(Effect.onError(() => Effect.sync(cached.preview.dispose)));
  return { uri: cached.preview.uri, exists: () => cached.file.exists };
});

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

/** The caller owns this cached file until disposal, unless it has been shared with another app. */
export async function downloadAttachmentForPreview(input: {
  readonly url: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
  readonly allowInlineImage?: boolean;
}): Promise<AttachmentPreviewFile | null> {
  const m = await getMessages();
  if (input.signal.aborted) return null;
  const { File } = await import("expo-file-system");
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    if (input.signal.aborted) {
      cached.preview.dispose();
      return null;
    }
    const inline = input.allowInlineImage && /^data:image\/([^,]+),([^#]*)/i.exec(input.url);
    if (/^(file|content):/.test(input.url)) {
      await new File(input.url).copy(cached.file);
    } else if (inline) {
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
    return cached.preview;
  } catch (cause) {
    // Android may leave a partial file after a failed or interrupted request.
    cached.preview.dispose();
    if (input.signal.aborted) return null;
    throw new Error(
      m(msg("Could not download the attachment. Check the connection and try again.")),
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
  const m = await getMessages();
  if ((await availableSharing(input.signal)) === null) return;
  const { File } = await import("expo-file-system");
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    if (input.signal.aborted) return;
    try {
      await new File(input.uri).copy(cached.file);
    } catch (cause) {
      if (input.signal.aborted) return;
      throw new Error(m(msg("Could not prepare the attachment for sharing.")), { cause });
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
