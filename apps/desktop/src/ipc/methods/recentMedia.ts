import * as NodeOS from "node:os";

import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import {
  DesktopRecentMediaFileSchema,
  DesktopRecentMediaItemSchema,
  DesktopRecentMediaListInputSchema,
  type DesktopRecentMediaFile,
  type DesktopRecentMediaItem,
  type DesktopRecentMediaSource,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { videoMimeType } from "@t3tools/shared/video";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const DEFAULT_LIMIT = 18;
const MAX_LIMIT = 36;
const MAX_SOURCE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_VIDEO_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
const MAX_TRACKED_TOKENS = 72;
const THUMBNAIL_SIZE = 240;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

type TrackedRecentMedia =
  | { readonly kind: "clipboard"; readonly name: string; readonly bytes: Uint8Array }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly dirPath: string;
      readonly name: string;
      readonly mimeType: string;
      readonly mediaKind: "image" | "video";
    };

const trackedByToken = new Map<string, TrackedRecentMedia>();
let trackedClipboardToken: string | null = null;

export function registerTrackedMedia(token: string, entry: TrackedRecentMedia): string {
  if (entry.kind === "clipboard") {
    if (trackedClipboardToken !== null) {
      trackedByToken.delete(trackedClipboardToken);
    }
    trackedClipboardToken = token;
  }
  trackedByToken.set(token, entry);
  while (trackedByToken.size > MAX_TRACKED_TOKENS) {
    const oldest = trackedByToken.keys().next().value;
    if (oldest === undefined) break;
    trackedByToken.delete(oldest);
    if (oldest === trackedClipboardToken) trackedClipboardToken = null;
  }
  return token;
}

const CAPTURE_FILENAME_PATTERN =
  /^screen\s*shot|^screenshot|^screen\s*recording|^screenrecording|^cleanshot|^capture/i;

export function classifyRecentMediaFile(
  fileName: string,
  directorySource: Exclude<DesktopRecentMediaSource, "clipboard">,
  options?: { readonly includeVideos?: boolean | undefined },
): {
  readonly mimeType: string;
  readonly mediaKind: "image" | "video";
  readonly source: Exclude<DesktopRecentMediaSource, "clipboard">;
} | null {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0) return null;
  const ext = fileName.slice(dotIndex).toLowerCase();
  const isCapture = directorySource === "screenshot" || CAPTURE_FILENAME_PATTERN.test(fileName);
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime !== undefined) {
    return {
      mimeType: imageMime,
      mediaKind: "image",
      source: isCapture ? "screenshot" : directorySource,
    };
  }
  if (options?.includeVideos) {
    const videoMime = videoMimeType({ name: fileName, mimeType: "" });
    if (videoMime !== null) {
      return {
        mimeType: videoMime,
        mediaKind: "video",
        source: isCapture ? "screenshot" : directorySource,
      };
    }
  }
  return null;
}

export function classifyRecentMediaImage(
  fileName: string,
  directorySource: Exclude<DesktopRecentMediaSource, "clipboard">,
): {
  readonly mimeType: string;
  readonly source: Exclude<DesktopRecentMediaSource, "clipboard">;
} | null {
  const classified = classifyRecentMediaFile(fileName, directorySource, { includeVideos: false });
  return classified ? { mimeType: classified.mimeType, source: classified.source } : null;
}

let cachedMacScreenshotDir: { readonly path: string | null; readonly readAt: number } | null = null;

const readMacScreenshotDirectory = Effect.fn("desktop.ipc.recentMedia.readMacScreenshotDirectory")(
  function* (platform: NodeJS.Platform) {
    if (platform !== "darwin") return null;
    const now = yield* Clock.currentTimeMillis;
    if (cachedMacScreenshotDir !== null && now - cachedMacScreenshotDir.readAt < 60_000) {
      return cachedMacScreenshotDir.path;
    }
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const raw = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("/usr/bin/defaults", ["read", "com.apple.screencapture", "location"], {
            stdin: "ignore",
            stderr: "ignore",
          }),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
          { concurrency: 2 },
        );
        return exitCode === 0 ? stdout.trim() : "";
      }),
    ).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map(Option.getOrElse(() => "")),
      Effect.orElseSucceed(() => ""),
    );
    const resolved = raw.startsWith("~/") ? path.join(NodeOS.homedir(), raw.slice(2)) : raw;
    const nextPath = resolved.length > 0 ? path.resolve(resolved) : null;
    cachedMacScreenshotDir = { path: nextPath, readAt: now };
    return nextPath;
  },
);

export interface CandidateDirectory {
  readonly path: string;
  readonly source: Exclude<DesktopRecentMediaSource, "clipboard">;
}

const candidateDirectories = Effect.fn("desktop.ipc.recentMedia.candidateDirectories")(function* (
  platform: NodeJS.Platform,
  includeVideos: boolean,
) {
  const path = yield* Path.Path;
  const home = NodeOS.homedir();
  const seen = new Set<string>();
  const dirs: CandidateDirectory[] = [];
  const push = (dirPath: string | null, source: Exclude<DesktopRecentMediaSource, "clipboard">) => {
    if (!dirPath) return;
    const normalized = path.resolve(dirPath);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    dirs.push({ path: normalized, source });
  };
  if (platform === "darwin") {
    push(yield* readMacScreenshotDirectory(platform), "screenshot");
  }
  push(path.join(home, "Desktop"), "desktop");
  push(path.join(home, "Downloads"), "downloads");
  push(path.join(home, "Pictures", "Screenshots"), "screenshot");
  push(path.join(home, "Pictures"), "pictures");
  if (includeVideos) {
    push(path.join(home, "Movies"), "movies");
    if (platform !== "darwin") {
      push(path.join(home, "Videos"), "movies");
    }
  }
  return dirs;
});

export interface DiscoveredMediaFile {
  readonly path: string;
  readonly dirPath: string;
  readonly name: string;
  readonly mimeType: string;
  readonly mediaKind: "image" | "video";
  readonly sizeBytes: number;
  readonly modifiedAt: number;
  readonly source: Exclude<DesktopRecentMediaSource, "clipboard">;
}

const verifyRegularContainedFile = Effect.fn("desktop.ipc.recentMedia.verifyRegularContainedFile")(
  function* (
    filePath: string,
    expectedDir: string,
    options?: { readonly resolvedExpectedDir?: string | undefined },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const linkInfo = yield* fs.lstat(filePath).pipe(Effect.option);
    if (Option.isNone(linkInfo) || linkInfo.value.type !== "File") return null;
    const [dirReal, fileReal] = yield* Effect.all([
      options?.resolvedExpectedDir !== undefined
        ? Effect.succeedSome(options.resolvedExpectedDir)
        : fs.realPath(expectedDir).pipe(Effect.option),
      fs.realPath(filePath).pipe(Effect.option),
    ]);
    if (
      Option.isNone(dirReal) ||
      Option.isNone(fileReal) ||
      path.dirname(fileReal.value) !== dirReal.value
    ) {
      return null;
    }
    return { info: linkInfo.value, dirRealPath: dirReal.value, fileRealPath: fileReal.value };
  },
);

export const readBoundedRegularFile = Effect.fn("desktop.ipc.recentMedia.readBoundedRegularFile")(
  function* (
    filePath: string,
    maxBytes: number,
    options?: { readonly expectedDir?: string | undefined },
  ) {
    const fs = yield* FileSystem.FileSystem;
    if (options?.expectedDir !== undefined) {
      const verified = yield* verifyRegularContainedFile(filePath, options.expectedDir);
      if (verified === null) return null;
    } else {
      const linkInfo = yield* fs.lstat(filePath).pipe(Effect.option);
      if (Option.isNone(linkInfo) || linkInfo.value.type !== "File") return null;
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(filePath, { flag: "r", noFollow: true }).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "BadArgument",
            () => fs.open(filePath, { flag: "r" }),
          ),
        );
        const fdInfo = yield* file.stat;
        if (fdInfo.type !== "File") return null;
        const reportedSize = Number(fdInfo.size);
        if (reportedSize > maxBytes) return null;

        // Static non-empty files fit in one exact allocation; probe 1 byte to detect concurrent growth.
        if (reportedSize > 0) {
          const buffer = new Uint8Array(reportedSize);
          let offset = 0;
          while (offset < reportedSize) {
            const bytesRead = yield* file.read(buffer.subarray(offset));
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          if (offset === 0) return null;
          if (offset < reportedSize) {
            return buffer.subarray(0, offset);
          }
          const probe = new Uint8Array(1);
          const extra = yield* file.read(probe);
          if (extra === 0) {
            return buffer;
          }
          if (reportedSize >= maxBytes) {
            return null;
          }
          const chunks: Uint8Array[] = [buffer, probe.subarray(0, extra)];
          let total = reportedSize + extra;
          while (total <= maxBytes) {
            const chunk = new Uint8Array(Math.min(64 * 1024, maxBytes - total + 1));
            const bytesRead = yield* file.read(chunk);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > maxBytes) return null;
            chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
          }
          if (total > maxBytes) return null;
          const combined = new Uint8Array(total);
          let pos = 0;
          for (const chunk of chunks) {
            combined.set(chunk, pos);
            pos += chunk.length;
          }
          return combined;
        }

        const chunks: Uint8Array[] = [];
        let total = 0;
        while (total <= maxBytes) {
          const chunk = new Uint8Array(Math.min(64 * 1024, maxBytes - total + 1));
          const bytesRead = yield* file.read(chunk);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > maxBytes) return null;
          chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
        }
        if (total === 0 || total > maxBytes) return null;
        if (chunks.length === 1) return chunks[0]!;
        const combined = new Uint8Array(total);
        let pos = 0;
        for (const chunk of chunks) {
          combined.set(chunk, pos);
          pos += chunk.length;
        }
        return combined;
      }),
    ).pipe(Effect.orElseSucceed(() => null));
  },
);

export const scanRecentMediaDirectories = Effect.fn("desktop.ipc.recentMedia.scanDirectories")(
  function* (
    dirs: readonly CandidateDirectory[],
    limit: number,
    options?: { readonly includeVideos?: boolean | undefined },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const discovered: DiscoveredMediaFile[] = [];

    yield* Effect.forEach(
      dirs,
      ({ path: dirPath, source }) =>
        Effect.gen(function* () {
          const dirReal = yield* fs.realPath(dirPath).pipe(Effect.option);
          if (Option.isNone(dirReal)) return;
          const entries = yield* fs
            .readDirectory(dirPath)
            .pipe(Effect.orElseSucceed(() => [] as string[]));
          const mediaEntries = entries.filter(
            (name) =>
              !name.startsWith(".") && classifyRecentMediaFile(name, source, options) !== null,
          );
          yield* Effect.forEach(
            mediaEntries,
            (name) =>
              Effect.gen(function* () {
                const classified = classifyRecentMediaFile(name, source, options);
                if (!classified) return;
                const fullPath = path.join(dirPath, name);
                const verified = yield* verifyRegularContainedFile(fullPath, dirPath, {
                  resolvedExpectedDir: dirReal.value,
                });
                if (verified === null) return;
                const sizeBytes = Number(verified.info.size);
                const maxBytes =
                  classified.mediaKind === "video"
                    ? MAX_SOURCE_VIDEO_BYTES
                    : MAX_SOURCE_IMAGE_BYTES;
                if (sizeBytes <= 0 || sizeBytes > maxBytes) return;
                const modifiedAt = Option.match(verified.info.mtime, {
                  onNone: () => 0,
                  onSome: (date) => date.getTime(),
                });
                discovered.push({
                  path: verified.fileRealPath,
                  dirPath: verified.dirRealPath,
                  name,
                  mimeType: classified.mimeType,
                  mediaKind: classified.mediaKind,
                  sizeBytes,
                  modifiedAt,
                  source: classified.source,
                });
              }),
            { concurrency: 8 },
          );
        }),
      { concurrency: 4 },
    );

    discovered.sort((left, right) => right.modifiedAt - left.modifiedAt);
    return discovered.slice(0, limit);
  },
);

async function createThumbnailDataUrl(
  filePath: string,
  mediaKind: "image" | "video",
  platform: NodeJS.Platform,
): Promise<string | null> {
  try {
    if (platform === "darwin" || platform === "win32") {
      const thumb = await Electron.nativeImage.createThumbnailFromPath(filePath, {
        width: THUMBNAIL_SIZE,
        height: THUMBNAIL_SIZE,
      });
      if (!thumb.isEmpty()) {
        return `data:image/jpeg;base64,${thumb.toJPEG(75).toString("base64")}`;
      }
    }
  } catch {
    // Fall back to direct image load below.
  }
  if (mediaKind === "video") return null;
  try {
    const img = Electron.nativeImage.createFromPath(filePath);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    const resized =
      size.width > THUMBNAIL_SIZE || size.height > THUMBNAIL_SIZE
        ? img.resize(
            size.width >= size.height ? { width: THUMBNAIL_SIZE } : { height: THUMBNAIL_SIZE },
          )
        : img;
    return `data:image/jpeg;base64,${resized.toJPEG(75).toString("base64")}`;
  } catch {
    return null;
  }
}

async function readClipboardMediaItem(
  token: string,
  now: number,
): Promise<DesktopRecentMediaItem | null> {
  try {
    if (!(await Electron.clipboard.has("image/png"))) return null;
    const clipboardItems = await Electron.clipboard.read();
    for (const item of clipboardItems) {
      if (!item.types.includes("image/png")) continue;
      const blob = await item.getType("image/png");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.length === 0 || bytes.length > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return null;
      const image = Electron.nativeImage.createFromBuffer(Buffer.from(bytes));
      if (image.isEmpty()) return null;
      const size = image.getSize();
      const resized =
        size.width > THUMBNAIL_SIZE || size.height > THUMBNAIL_SIZE
          ? image.resize(
              size.width >= size.height ? { width: THUMBNAIL_SIZE } : { height: THUMBNAIL_SIZE },
            )
          : image;
      const thumbnailDataUrl = `data:image/jpeg;base64,${resized.toJPEG(75).toString("base64")}`;
      const name = "clipboard-image.png";
      const id = registerTrackedMedia(token, {
        kind: "clipboard",
        name,
        bytes,
      });
      return {
        id,
        name,
        mimeType: "image/png",
        sizeBytes: bytes.length,
        modifiedAt: now,
        source: "clipboard",
        mediaKind: "image",
        thumbnailDataUrl,
      };
    }
    return null;
  } catch {
    return null;
  }
}

const listRecentMediaItems = Effect.fn("desktop.ipc.recentMedia.listItems")(function* (
  limit: number,
  includeVideos: boolean,
) {
  const platform = yield* HostProcess.Platform;
  const now = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const capped = Math.max(1, Math.min(MAX_LIMIT, limit));
  const items: DesktopRecentMediaItem[] = [];

  const clipboardToken = yield* random.uuidV4();
  const clipboardItem = yield* Effect.promise(() => readClipboardMediaItem(clipboardToken, now));
  if (clipboardItem !== null) {
    items.push(clipboardItem);
  }
  const remaining = Math.max(0, capped - items.length);
  if (remaining === 0) return items;

  const dirs = yield* candidateDirectories(platform, includeVideos);
  const files = yield* scanRecentMediaDirectories(dirs, remaining + 6, { includeVideos });
  const thumbnails = yield* Effect.forEach(
    files,
    (file) =>
      Effect.promise(() => createThumbnailDataUrl(file.path, file.mediaKind, platform)).pipe(
        Effect.map((thumbnailDataUrl) => ({ file, thumbnailDataUrl })),
      ),
    { concurrency: 6 },
  );
  for (const { file, thumbnailDataUrl } of thumbnails) {
    if (items.length >= capped) break;
    if (thumbnailDataUrl === null && file.mediaKind !== "video") continue;
    const token = yield* random.uuidV4();
    const id = registerTrackedMedia(token, {
      kind: "file",
      path: file.path,
      dirPath: file.dirPath,
      name: file.name,
      mimeType: file.mimeType,
      mediaKind: file.mediaKind,
    });
    items.push({
      id,
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      modifiedAt: file.modifiedAt,
      source: file.source,
      mediaKind: file.mediaKind,
      thumbnailDataUrl: thumbnailDataUrl ?? "",
    });
  }
  return items;
});

export const readTrackedRecentMediaFile = Effect.fn("desktop.ipc.recentMedia.readTrackedFile")(
  function* (
    id: string,
  ): Effect.fn.Return<DesktopRecentMediaFile | null, never, FileSystem.FileSystem | Path.Path> {
    const entry = trackedByToken.get(id);
    if (entry === undefined) return null;
    if (entry.kind === "clipboard") {
      return { name: entry.name, mimeType: "image/png", bytes: entry.bytes };
    }
    const maxBytes = entry.mediaKind === "video" ? MAX_SOURCE_VIDEO_BYTES : MAX_SOURCE_IMAGE_BYTES;
    // Convert HEIC/HEIF on macOS to JPEG so web/renderer preview and providers accept it seamlessly.
    if (entry.mimeType === "image/heic" || entry.mimeType === "image/heif") {
      const verified = yield* verifyRegularContainedFile(entry.path, entry.dirPath);
      if (verified === null) return null;
      const sizeBytes = Number(verified.info.size);
      if (sizeBytes <= 0 || sizeBytes > maxBytes) return null;
      const converted = yield* Effect.promise(() =>
        Electron.nativeImage
          .createThumbnailFromPath(verified.fileRealPath, { width: 2048, height: 2048 })
          .catch(() => Electron.nativeImage.createFromPath(verified.fileRealPath)),
      ).pipe(Effect.orElseSucceed(() => null));
      if (converted && !converted.isEmpty()) {
        const jpeg = converted.toJPEG(85);
        const baseName = entry.name.replace(/\.[^.]+$/, "") || "photo";
        return {
          name: `${baseName}.jpg`,
          mimeType: "image/jpeg",
          bytes: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength),
        };
      }
    }
    const bytes = yield* readBoundedRegularFile(entry.path, maxBytes, {
      expectedDir: entry.dirPath,
    });
    if (bytes === null) return null;
    return {
      name: entry.name,
      mimeType: entry.mimeType,
      bytes,
    };
  },
);

export const listRecentMedia = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_RECENT_MEDIA_CHANNEL,
  payload: Schema.optional(DesktopRecentMediaListInputSchema),
  result: Schema.Array(DesktopRecentMediaItemSchema),
  handler: Effect.fn("desktop.ipc.recentMedia.list")(function* (options) {
    const limit = options?.limit ?? DEFAULT_LIMIT;
    const includeVideos = options?.includeVideos === true;
    return yield* listRecentMediaItems(limit, includeVideos);
  }),
});

export const readRecentMediaFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.READ_RECENT_MEDIA_FILE_CHANNEL,
  payload: Schema.String,
  result: Schema.NullOr(DesktopRecentMediaFileSchema),
  handler: Effect.fn("desktop.ipc.recentMedia.readFile")(function* (id) {
    return yield* readTrackedRecentMediaFile(id);
  }),
});
