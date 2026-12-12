import type { ThreadId } from "@t3tools/contracts";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { stripSlashPrefixedWindowsDrive } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  resolveCanonicalMediaFilePath,
  viewedImageSnapshotLocation,
  viewedImageThreadDir,
} from "./AssetAccess.ts";
import { openMediaFile } from "./MediaFile.ts";

const SNAPSHOT_TIMEOUT = "1 second";
const VIEWED_IMAGE_SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;

export class ViewedImageSnapshot extends Context.Reference<{
  readonly snapshot: (input: {
    readonly threadId: ThreadId;
    readonly viewedImagePath: string;
  }) => Effect.Effect<void>;
  readonly deleteThread: (threadId: ThreadId) => Effect.Effect<void>;
}>("t3/assets/ViewedImageSnapshot", {
  defaultValue: () => ({
    snapshot: () => Effect.void,
    deleteThread: () => Effect.void,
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
  return /[\r\n\0]/.test(candidate) ? null : stripSlashPrefixedWindowsDrive(candidate);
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
    const mediaContext = yield* Effect.context<
      | ServerConfig.ServerConfig
      | FileSystem.FileSystem
      | Path.Path
      | ChildProcessSpawner.ChildProcessSpawner
    >();
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;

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
      const resolved = yield* resolveCanonicalMediaFilePath({
        rawPath: normalizedPath,
        resolveWorkspaceRoot: resolveThreadWorkspaceRoot(threadId),
      }).pipe(
        Effect.provideContext(mediaContext),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, environment),
      );
      if (resolved === null) return;

      const mimeType = mediaMimeTypeFromExtension(path.extname(resolved.requestedPath));
      if (mimeType === null || !mimeType.startsWith("image/")) return;
      const extension = inferImageExtension({ mimeType, fileName: resolved.requestedPath });
      if (!SAFE_IMAGE_FILE_EXTENSIONS.has(extension)) return;

      const location = viewedImageSnapshotLocation({
        attachmentsDir: config.attachmentsDir,
        threadId,
        requestedPath: resolved.requestedPath,
        extension,
        platform,
        path,
      });
      if (location === null) return;

      const bytes = yield* openMediaFile(resolved.canonicalFile).pipe(
        Effect.flatMap((file) =>
          file === null ||
          file.info.size === 0n ||
          file.info.size > BigInt(VIEWED_IMAGE_SNAPSHOT_MAX_BYTES)
            ? Effect.succeed(null)
            : Effect.promise(() => file.handle.readFile().catch(() => null)),
        ),
        Effect.scoped,
      );
      if (
        bytes === null ||
        bytes.byteLength === 0 ||
        bytes.byteLength > VIEWED_IMAGE_SNAPSHOT_MAX_BYTES ||
        timedOut.value
      ) {
        return;
      }

      yield* fileSystem.makeDirectory(path.dirname(location.fullPath), { recursive: true });
      const tempPath = `${location.fullPath}.${yield* random.uuidV4()}.part`;
      const cleanupTempFile = fileSystem.remove(tempPath).pipe(Effect.ignore);
      yield* fileSystem.writeFile(tempPath, bytes).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            timedOut.value ? cleanupTempFile : fileSystem.rename(tempPath, location.fullPath),
          ),
        ),
        Effect.onError(() => cleanupTempFile),
      );
    });

    return {
      snapshot: Effect.fn("ViewedImageSnapshot.snapshot")(function* (input) {
        const normalizedPath = normalizeViewedImagePath(input.viewedImagePath);
        if (normalizedPath === null) return;
        // Fork into the service scope so a stalled disk operation cannot block provider event delivery.
        const timedOut = { value: false };
        const fiber = yield* captureDiskImage(input.threadId, normalizedPath, timedOut).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logDebug("Failed to snapshot viewed image", {
                threadId: input.threadId,
                cause,
              }),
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
        }
      }),
      deleteThread: Effect.fn("ViewedImageSnapshot.deleteThread")(function* (threadId) {
        const dir = viewedImageThreadDir(config.attachmentsDir, threadId);
        if (dir === null) return;
        yield* fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
      }),
    };
  }),
);
