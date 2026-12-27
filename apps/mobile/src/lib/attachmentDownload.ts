import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";
import type { Directory, File as ExpoFile } from "expo-file-system";
import type { SharingOptions } from "expo-sharing";
import { type M, getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import { isAppActive, isAppForeground, subscribeAppState } from "./appState";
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
      shared = true;
    },
  };
}

export function nativeViewerErrorMessage(cause: unknown, m: M): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return /ActivityNotFound|cannot be previewed/i.test(text)
    ? m(msg("No app on this device can show this format. Save or share it to open it elsewhere."))
    : m(msg("The file could not be opened. Check the connection and try again."));
}

/**
 * The response is not the file its URL names: a forge's page about that file, or an HTTP error from
 * a site that wants the browser's login.
 */
export class FileResponseMismatchError extends Schema.TaggedError<FileResponseMismatchError>()(
  "FileResponseMismatchError",
  { message: Schema.String },
) {}

const isFileResponseMismatchError = Schema.is(FileResponseMismatchError);

/** Native code reports it by message: the iOS viewer, and expo-file-system for an HTTP error. */
export function isFileResponseMismatch(cause: unknown): boolean {
  return (
    isFileResponseMismatchError(cause) ||
    (cause instanceof Error &&
      (/did not serve the file|response has status: \d/i.test(cause.message) ||
        isFileResponseMismatch(cause.cause)))
  );
}

/** Saves the file a web link names, unless the server answers with an error or a web page. */
async function downloadWebLink(uri: string, file: ExpoFile, signal: AbortSignal): Promise<void> {
  // expo/fetch, not File.downloadFileAsync: that one does not return the Content-Type.
  const { fetch } = await import("expo/fetch");
  const response = await fetch(uri, { signal });
  const mimeType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!response.ok) {
    await response.body?.cancel();
    throw new FileResponseMismatchError({ message: "The link did not serve the file." });
  }
  if (!response.body) throw new Error("The link returned no content.");
  await response.body.pipeTo(file.writableStream(), { signal });
  if (mimeType !== "text/html" && mimeType !== "application/xhtml+xml") return;
  // Servers also label real documents text/html, so the bytes have to look like markup too.
  const { FileMode } = await import("expo-file-system");
  const handle = file.open(FileMode.ReadOnly);
  try {
    const start = String.fromCharCode(...(await handle.readBytes(1024)));
    if (/^(?:\u00ef\u00bb\u00bf)?\s*(?:<|$)/.test(start)) {
      throw new FileResponseMismatchError({ message: "The link did not serve the file." });
    }
  } finally {
    handle.close();
  }
}

export async function openAttachmentInViewer(input: {
  readonly uri: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
  readonly webLink?: boolean;
}): Promise<void> {
  const { File } = await import("expo-file-system");
  const { requireNativeModule } = await import("expo");
  if (input.signal.aborted) return;
  const cached = await createCachedAttachmentFile(input.attachment);
  try {
    if (/^(file|content):/.test(input.uri)) {
      await new File(input.uri).copy(cached.file);
    } else if (input.webLink) {
      await downloadWebLink(input.uri, cached.file, input.signal);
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
 * iOS cuts a normal download off soon after the app leaves the screen. A background one goes on, but
 * can be many times slower. So the normal one runs while the app is open, the background one joins
 * when it leaves, and the first to finish wins. Control Center or a system prompt only looks like
 * leaving, so the background one stops again after those.
 */
async function downloadThroughSuspension(
  url: string,
  file: ExpoFile,
  userSignal: AbortSignal,
): Promise<() => void> {
  const { File } = await import("expo-file-system");
  const finished = new AbortController();
  const signal = AbortSignal.any([userSignal, finished.signal]);
  const disposed = Promise.withResolvers<void>();

  const inApp = (signal: AbortSignal) => File.downloadFileAsync(url, file, { signal });
  const inBackground = async (signal: AbortSignal) => {
    const copy = new File(file.parentDirectory, uuidv4());
    const task = File.createDownloadTask(url, copy, {
      signal,
      deferBackgroundSessionCompletion: true,
    });
    await task.downloadAsync();
    // Lets iOS suspend the app again once nobody needs the file.
    void disposed.promise.then(() => task.acknowledgeBackgroundCompletionAsync()).catch(() => {});
    // It can finish before the cancel reaches iOS.
    if (signal.aborted) {
      copy.delete();
      signal.throwIfAborted();
    }
    await copy.move(file);
  };

  let unsubscribe = () => {};
  try {
    await new Promise<unknown>((resolve, reject) => {
      type Download = (signal: AbortSignal) => Promise<unknown>;
      const running = new Map<Download, AbortController>();
      let left = false;
      const start = (download: Download) => {
        if (running.has(download)) return;
        const attempt = new AbortController();
        running.set(download, attempt);
        if (download === inApp) left = false;
        download(AbortSignal.any([signal, attempt.signal])).then(resolve, (error) => {
          if (signal.aborted) return reject(error);
          if (attempt.signal.aborted) return;
          running.delete(download);
          // Away from the screen, the save goes on when the app returns.
          if (!isAppActive()) return;
          // iOS may report a download it cut off only after the app is back.
          if (left) start(inApp);
          else if (running.size === 0) reject(error);
        });
      };
      const onAppState = () => {
        left ||= !isAppForeground();
        if (!isAppActive()) return start(inBackground);
        if (!left && running.has(inApp)) {
          running.get(inBackground)?.abort();
          running.delete(inBackground);
        }
        start(inApp);
      };
      signal.addEventListener("abort", reject);
      unsubscribe = subscribeAppState(onAppState);
      onAppState();
    });
  } catch (error) {
    disposed.resolve();
    throw error;
  } finally {
    unsubscribe();
    finished.abort();
  }
  return disposed.resolve;
}

/** The caller owns this cached file until disposal, unless it has been shared with another app. */
export async function downloadAttachmentForPreview(input: {
  readonly url: string;
  readonly attachment: AttachmentFileMetadata;
  readonly signal: AbortSignal;
  readonly allowInlineImage?: boolean;
  /** Keeps the download going after the app leaves the screen, until the file is disposed. */
  readonly background?: boolean;
}): Promise<AttachmentPreviewFile | null> {
  if (input.signal.aborted) return null;
  const { File } = await import("expo-file-system");
  const cached = await createCachedAttachmentFile(input.attachment);
  let endBackground = () => {};
  const preview: AttachmentPreviewFile = {
    ...cached.preview,
    dispose: () => {
      cached.preview.dispose();
      endBackground();
    },
  };
  try {
    if (input.signal.aborted) {
      preview.dispose();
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
    } else if (input.background && Platform.OS === "ios") {
      endBackground = await downloadThroughSuspension(input.url, cached.file, input.signal);
    } else {
      await File.downloadFileAsync(input.url, cached.file, { signal: input.signal });
    }
    if (input.signal.aborted) {
      preview.dispose();
      return null;
    }
    return preview;
  } catch (cause) {
    // Android may leave a partial file after a failed or interrupted request.
    preview.dispose();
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
