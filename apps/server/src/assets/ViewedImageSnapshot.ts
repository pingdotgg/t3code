import type { ThreadId, TurnItemId } from "@t3tools/contracts";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { stripSlashPrefixedWindowsDrive } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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

const SNAPSHOT_TIMEOUT = "1 second";
const VIEWED_IMAGE_SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;
const MAX_CAPTURED_ENTRIES = 256;

export class ViewedImageSnapshot extends Context.Reference<{
  readonly snapshot: (input: {
    readonly threadId: ThreadId;
    readonly itemId?: TurnItemId;
    readonly viewedImagePath: string;
  }) => Effect.Effect<string | null>;
}>("t3/assets/ViewedImageSnapshot", {
  defaultValue: () => ({ snapshot: () => Effect.succeed(null) }),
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
  return /[\r\n\0]/.test(candidate) ? null : stripSlashPrefixedWindowsDrive(candidate);
}

function isFileMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "ENOENT") return true;
  if ("reason" in error && typeof error.reason === "object" && error.reason !== null) {
    if ("_tag" in error.reason && error.reason._tag === "NotFound") return true;
  }
  return "cause" in error ? isFileMissingError(error.cause) : false;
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

    const capturedIds = new Map<string, { readonly attachmentId: string; readonly path: string }>();

    const resolveThreadWorkspaceRoot = Effect.fnUntraced(function* (threadId: ThreadId) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null) return undefined;
      if (thread.worktreePath !== null) return thread.worktreePath;
      const project = yield* projectStore.get(thread.projectId);
      return Option.isSome(project) ? project.value.workspaceRoot : undefined;
    });

    const captureDiskImage = Effect.fnUntraced(function* (
      threadId: ThreadId,
      normalizedPath: string,
      timedOut: { value: boolean },
    ) {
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
      if (bytes === null || timedOut.value) return null;

      const attachmentId = createViewedImageAttachmentId(threadId, extension, bytes);
      if (attachmentId === null) return null;
      const targetPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${attachmentId}${extension}`,
      });
      if (targetPath === null) return null;
      if (yield* fileSystem.exists(targetPath)) return attachmentId;

      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      const tempPath = `${targetPath}.${yield* random.uuidV4()}.part`;
      const cleanupTempFile = fileSystem.remove(tempPath).pipe(Effect.ignore);
      yield* fileSystem.writeFile(tempPath, bytes).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (timedOut.value) return cleanupTempFile.pipe(Effect.as(null));
            return fileSystem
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
              );
          }),
        ),
        Effect.onError(() => cleanupTempFile),
      );
      return timedOut.value ? null : attachmentId;
    });

    return {
      snapshot: Effect.fn("ViewedImageSnapshot.snapshot")(function* (input) {
        const normalizedPath = normalizeViewedImagePath(input.viewedImagePath);
        if (normalizedPath === null) return null;
        const key = input.itemId === undefined ? undefined : `${input.threadId}\0${input.itemId}`;
        if (key !== undefined) {
          const cached = capturedIds.get(key);
          if (cached?.path === normalizedPath) return cached.attachmentId;
        }

        // Fork into the service scope so a stalled disk operation cannot block provider event delivery.
        const timedOut = { value: false };
        const fiber = yield* captureDiskImage(input.threadId, normalizedPath, timedOut).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to snapshot viewed image", {
                threadId: input.threadId,
                cause,
              }).pipe(Effect.as(null)),
          ),
          Effect.orDie,
          Effect.forkIn(layerScope),
        );
        const awaited = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(SNAPSHOT_TIMEOUT));
        if (Option.isNone(awaited)) {
          timedOut.value = true;
          yield* Fiber.interrupt(fiber).pipe(Effect.forkIn(layerScope));
          yield* Effect.logDebug("Timed out snapshotting viewed image", {
            threadId: input.threadId,
          });
          return null;
        }
        const attachmentId = Exit.isSuccess(awaited.value) ? awaited.value.value : null;
        if (key !== undefined && attachmentId !== null) {
          capturedIds.delete(key);
          while (capturedIds.size >= MAX_CAPTURED_ENTRIES) {
            const oldest = capturedIds.keys().next().value;
            if (oldest === undefined) break;
            capturedIds.delete(oldest);
          }
          capturedIds.set(key, { attachmentId, path: normalizedPath });
        }
        return attachmentId;
      }),
    };
  }),
);
