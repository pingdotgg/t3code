import type { ThreadId, TurnItemId } from "@t3tools/contracts";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { stripSlashPrefixedWindowsDrive } from "@t3tools/shared/path";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createViewedImageAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { resolveCanonicalMediaFilePath } from "./AssetAccess.ts";
import { openMediaFile, readMediaFileBytes } from "./MediaFile.ts";

const READ_TIMEOUT = "500 millis";
const WRITE_TIMEOUT = "1 second";
const TEMP_CLEANUP_TIMEOUT = "250 millis";
// Allow full-resolution desktop/device screenshots beyond the 10 MiB send-turn upload cap while
// keeping both in-memory prefetching and attachment disk usage bounded.
const VIEWED_IMAGE_SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;
const MAX_PREFETCH_ENTRIES = 16;
const MAX_PREFETCH_BYTES = 2 * VIEWED_IMAGE_SNAPSHOT_MAX_BYTES;
export const VIEWED_IMAGE_PREFETCH_TTL = "60 seconds";
const MAX_CAPTURED_ENTRIES = 256;

interface SnapshotPayload {
  readonly bytes: Uint8Array;
  readonly extension: string;
}

interface PrefetchEntry extends SnapshotPayload {
  readonly viewedImagePath: string;
  readonly expiryFiber: Fiber.Fiber<void>;
}

interface CapturedEntry {
  readonly attachmentId: string;
  readonly viewedImagePath: string;
}

export class ViewedImageSnapshot extends Context.Reference<{
  readonly prefetch: (input: {
    readonly threadId: ThreadId;
    readonly itemId: string;
    readonly viewedImagePath: string;
    readonly output?: unknown;
  }) => Effect.Effect<void>;
  readonly dropPrefetch: (input: {
    readonly threadId: ThreadId;
    readonly itemId: string;
  }) => Effect.Effect<void>;
  readonly snapshot: (input: {
    readonly threadId: ThreadId;
    readonly itemId?: TurnItemId;
    readonly viewedImagePath: string;
    readonly output?: unknown;
  }) => Effect.Effect<string | null>;
}>("t3/assets/ViewedImageSnapshot", {
  defaultValue: () => ({
    prefetch: () => Effect.void,
    dropPrefetch: () => Effect.void,
    snapshot: () => Effect.succeed(null),
  }),
}) {}

function normalizeViewedImagePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  let candidate = trimmed;
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileUrlHref(trimmed);
    if (parsed === null) return null;
    candidate = safeDecodeURIComponent(parsed.path);
  }
  if (/[\r\n\0]/.test(candidate)) return null;
  return stripSlashPrefixedWindowsDrive(candidate);
}

function readOutputInlineImage(output: unknown): SnapshotPayload | null {
  const image = toolOutputImages(output)[0];
  if (image?.data === undefined || image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH) {
    return null;
  }
  const declaredMimeType = image.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const normalizedDeclared = declaredMimeType === "image/jpg" ? "image/jpeg" : declaredMimeType;
  const decoded = Base64.decode(image.data);
  if (decoded._tag !== "Success") return null;
  const bytes = decoded.success;
  if (bytes.byteLength === 0 || bytes.byteLength > VIEWED_IMAGE_SNAPSHOT_MAX_BYTES) {
    return null;
  }
  const detectedMimeType = imageMimeTypeFromBytes(bytes);
  if (detectedMimeType === null || detectedMimeType !== normalizedDeclared) return null;
  const extension = inferImageExtension({ mimeType: detectedMimeType });
  if (!SAFE_IMAGE_FILE_EXTENSIONS.has(extension)) return null;
  return { bytes, extension };
}

function isFileMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  if (code === "ENOENT") return true;
  if ("reason" in error && typeof error.reason === "object" && error.reason !== null) {
    if ("_tag" in error.reason && error.reason._tag === "NotFound") return true;
  }
  return "cause" in error ? isFileMissingError(error.cause) : false;
}

function itemKey(threadId: ThreadId, itemId: string): string {
  return `${threadId}\0${itemId}`;
}

export const layer = Layer.effect(
  ViewedImageSnapshot,
  Effect.gen(function* () {
    const layerScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const random = yield* SecureRandom.SecureRandom;
    const mediaServices = yield* Effect.context<
      | ServerConfig.ServerConfig
      | FileSystem.FileSystem
      | Path.Path
      | ChildProcessSpawner.ChildProcessSpawner
    >();
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;

    const prefetched = new Map<string, PrefetchEntry>();
    let prefetchedBytes = 0;
    const capturedIds = new Map<string, CapturedEntry>();

    const recordCaptured = (key: string, attachmentId: string, viewedImagePath: string) => {
      capturedIds.delete(key);
      while (capturedIds.size >= MAX_CAPTURED_ENTRIES) {
        const oldest = capturedIds.keys().next().value;
        if (oldest === undefined) break;
        capturedIds.delete(oldest);
      }
      capturedIds.set(key, { attachmentId, viewedImagePath });
    };

    // Internal helpers below are covered by ViewedImageSnapshot's traced service spans.
    const removePrefetch = Effect.fnUntraced(function* (key: string) {
      const existing = prefetched.get(key);
      if (existing === undefined) return null;
      prefetched.delete(key);
      prefetchedBytes -= existing.bytes.byteLength;
      yield* Fiber.interrupt(existing.expiryFiber);
      return existing;
    });

    const cachePrefetch = Effect.fnUntraced(function* (
      key: string,
      viewedImagePath: string,
      payload: SnapshotPayload,
    ) {
      let entry: PrefetchEntry | undefined;
      const expiryFiber = yield* Effect.sleep(VIEWED_IMAGE_PREFETCH_TTL).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (entry !== undefined && prefetched.get(key) === entry) {
              prefetched.delete(key);
              prefetchedBytes -= entry.bytes.byteLength;
            }
          }),
        ),
        Effect.forkIn(layerScope),
      );
      // Update map, byte accounting, and evictions synchronously so concurrent prefetches cannot drift.
      const displacedFibers: Array<Fiber.Fiber<void>> = [];
      const existing = prefetched.get(key);
      if (existing !== undefined) {
        prefetched.delete(key);
        prefetchedBytes -= existing.bytes.byteLength;
        displacedFibers.push(existing.expiryFiber);
      }
      while (
        prefetched.size >= MAX_PREFETCH_ENTRIES ||
        (prefetched.size > 0 && prefetchedBytes + payload.bytes.byteLength > MAX_PREFETCH_BYTES)
      ) {
        const oldest = prefetched.entries().next().value;
        if (oldest === undefined) break;
        prefetched.delete(oldest[0]);
        prefetchedBytes -= oldest[1].bytes.byteLength;
        displacedFibers.push(oldest[1].expiryFiber);
      }
      entry = { ...payload, viewedImagePath, expiryFiber };
      prefetched.set(key, entry);
      prefetchedBytes += entry.bytes.byteLength;
      if (displacedFibers.length > 0) {
        yield* Effect.forEach(displacedFibers, (fiber) => Fiber.interrupt(fiber), {
          discard: true,
        });
      }
    });

    const resolveThreadWorkspaceRoot = Effect.fnUntraced(function* (threadId: ThreadId) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null) return undefined;
      if (thread.worktreePath !== null) return thread.worktreePath;
      const project = yield* projectStore.get(thread.projectId);
      return Option.isSome(project) ? project.value.workspaceRoot : undefined;
    });

    const readDiskImage = Effect.fnUntraced(function* (threadId: ThreadId, normalizedPath: string) {
      const canonicalFile = yield* resolveCanonicalMediaFilePath({
        rawPath: normalizedPath,
        resolveWorkspaceRoot: resolveThreadWorkspaceRoot(threadId),
      }).pipe(
        Effect.provideContext(mediaServices),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, environment),
      );
      if (canonicalFile === null) return null;

      const mimeType = mediaMimeTypeFromExtension(path.extname(canonicalFile));
      if (mimeType === null || !mimeType.startsWith("image/")) return null;
      const extension = inferImageExtension({ mimeType, fileName: canonicalFile });
      if (!SAFE_IMAGE_FILE_EXTENSIONS.has(extension)) return null;

      const bytes = yield* openMediaFile(canonicalFile).pipe(
        Effect.flatMap((file) =>
          file === null
            ? Effect.succeed(null)
            : readMediaFileBytes(canonicalFile, file, VIEWED_IMAGE_SNAPSHOT_MAX_BYTES),
        ),
        Effect.scoped,
        Effect.catchIf(isFileMissingError, () => Effect.succeed(null)),
      );
      return bytes === null ? null : { bytes, extension };
    });

    const readDiskImageBounded = Effect.fnUntraced(function* (
      threadId: ThreadId,
      normalizedPath: string,
    ) {
      const result = yield* readDiskImage(threadId, normalizedPath).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logDebug("Failed reading viewed image from disk for snapshot", {
              threadId,
              cause,
            }).pipe(Effect.as(null)),
        ),
        Effect.timeoutOption(READ_TIMEOUT),
      );
      if (Option.isNone(result)) {
        yield* Effect.logDebug("Timed out reading viewed image for snapshot", { threadId });
        return null;
      }
      return result.value;
    });

    const persistSnapshot = Effect.fnUntraced(function* (
      threadId: ThreadId,
      payload: SnapshotPayload,
    ) {
      const attachmentId = createViewedImageAttachmentId(
        threadId,
        payload.extension,
        payload.bytes,
      );
      if (attachmentId === null) return null;
      const targetPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${attachmentId}${payload.extension}`,
      });
      if (targetPath === null) return null;
      if (yield* fileSystem.exists(targetPath)) {
        return attachmentId;
      }

      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      const tempPath = `${targetPath}.${yield* random.uuidV4()}.part`;
      const cleanupTempFile = fileSystem
        .remove(tempPath)
        .pipe(Effect.timeoutOption(TEMP_CLEANUP_TIMEOUT), Effect.ignore);
      // Keep the temp write interruptible so slow disks time out cleanly, while rename stays atomic.
      yield* fileSystem.writeFile(tempPath, payload.bytes).pipe(
        Effect.andThen(
          Effect.uninterruptible(
            fileSystem
              .rename(tempPath, targetPath)
              .pipe(
                Effect.catch((renameError) =>
                  fileSystem
                    .exists(targetPath)
                    .pipe(
                      Effect.flatMap((exists) =>
                        exists ? cleanupTempFile : Effect.fail(renameError),
                      ),
                    ),
                ),
              ),
          ),
        ),
        Effect.onError(() => cleanupTempFile),
      );
      return attachmentId;
    });

    const persistSnapshotBounded = Effect.fnUntraced(function* (
      threadId: ThreadId,
      payload: SnapshotPayload,
    ) {
      const result = yield* persistSnapshot(threadId, payload).pipe(
        Effect.timeoutOption(WRITE_TIMEOUT),
      );
      if (Option.isNone(result)) {
        yield* Effect.logDebug("Timed out writing viewed image snapshot", { threadId });
        return null;
      }
      return result.value;
    });

    return {
      prefetch: Effect.fn("ViewedImageSnapshot.prefetch")(
        function* (input) {
          const normalizedPath = normalizeViewedImagePath(input.viewedImagePath);
          if (normalizedPath === null) return;
          const key = itemKey(input.threadId, input.itemId);
          if (capturedIds.get(key)?.viewedImagePath === normalizedPath) return;
          const inlinePayload = /\.svg$/i.test(normalizedPath)
            ? null
            : readOutputInlineImage(input.output);
          if (inlinePayload !== null) {
            yield* cachePrefetch(key, normalizedPath, inlinePayload);
            return;
          }
          if (prefetched.get(key)?.viewedImagePath === normalizedPath) return;
          const payload = yield* readDiskImageBounded(input.threadId, normalizedPath);
          if (payload !== null) {
            yield* cachePrefetch(key, normalizedPath, payload);
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("Failed to prefetch viewed image", {
                  threadId: input.threadId,
                  cause,
                }),
            ),
            Effect.orDie,
          ),
      ),
      dropPrefetch: Effect.fn("ViewedImageSnapshot.dropPrefetch")(function* (input) {
        yield* removePrefetch(itemKey(input.threadId, input.itemId));
      }),
      snapshot: Effect.fn("ViewedImageSnapshot.snapshot")(
        function* (input) {
          const normalizedPath = normalizeViewedImagePath(input.viewedImagePath);
          if (normalizedPath === null) return null;
          const key =
            input.itemId === undefined ? undefined : itemKey(input.threadId, input.itemId);
          if (key !== undefined) {
            const cached = capturedIds.get(key);
            if (cached?.viewedImagePath === normalizedPath) {
              yield* removePrefetch(key);
              return cached.attachmentId;
            }
          }
          if (input.itemId !== undefined && key !== undefined) {
            const existing = yield* projections.getTurnItem({
              threadId: input.threadId,
              itemId: input.itemId,
            });
            if (
              existing?.type === "dynamic_tool" &&
              existing.viewedImageAttachmentId !== undefined &&
              existing.viewedImagePath !== undefined &&
              normalizeViewedImagePath(existing.viewedImagePath) === normalizedPath
            ) {
              yield* removePrefetch(key);
              recordCaptured(key, existing.viewedImageAttachmentId, normalizedPath);
              return existing.viewedImageAttachmentId;
            }
          }
          const prefetchedEntry = key === undefined ? null : (prefetched.get(key) ?? null);
          const prefetchedPayload =
            prefetchedEntry !== null && prefetchedEntry.viewedImagePath === normalizedPath
              ? prefetchedEntry
              : null;
          if (key !== undefined && prefetchedEntry !== null && prefetchedPayload === null) {
            yield* removePrefetch(key);
          }
          // Prefer inline output (skipping rasterized output for .svg paths so mobile's SVG renderer
          // receives actual SVG bytes), then bytes prefetched while the tool was running (preserving
          // the viewed screenshot if the scratch path was overwritten or deleted), then live disk.
          const inlinePayload = /\.svg$/i.test(normalizedPath)
            ? null
            : readOutputInlineImage(input.output);
          const payload =
            inlinePayload ??
            prefetchedPayload ??
            (yield* readDiskImageBounded(input.threadId, normalizedPath));
          if (payload === null) return null;
          const attachmentId = yield* persistSnapshotBounded(input.threadId, payload);
          if (key !== undefined && attachmentId !== null) {
            if (prefetched.get(key)?.viewedImagePath === normalizedPath) {
              yield* removePrefetch(key);
            }
            recordCaptured(key, attachmentId, normalizedPath);
          }
          return attachmentId;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("Failed to snapshot viewed image", {
                  threadId: input.threadId,
                  cause,
                }).pipe(Effect.as(null)),
            ),
            Effect.orDie,
          ),
      ),
    };
  }),
);
