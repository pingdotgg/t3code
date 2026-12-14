import type { ThreadId } from "@t3tools/contracts";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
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
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  resolveCanonicalMediaFilePath,
  viewedImageSnapshotPath,
  viewedImageThreadDir,
} from "./AssetAccess.ts";
import { openMediaFile } from "./MediaFile.ts";

const SNAPSHOT_TIMEOUT = "1 second";
const SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;

export class ViewedImageSnapshot extends Context.Reference<{
  readonly snapshot: (threadId: ThreadId, viewedImagePath: string) => Effect.Effect<void>;
  readonly deleteThread: (threadId: ThreadId) => Effect.Effect<void>;
}>("t3/assets/ViewedImageSnapshot", {
  defaultValue: () => ({ snapshot: () => Effect.void, deleteThread: () => Effect.void }),
}) {}

function normalizeViewedImagePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  const candidate = /^file:/i.test(trimmed)
    ? Option.getOrNull(
        Option.map(Option.fromNullishOr(parseFileUrlHref(trimmed)), (p) =>
          safeDecodeURIComponent(p.path),
        ),
      )
    : trimmed;
  return candidate === null || /[\r\n\0]/.test(candidate)
    ? null
    : stripSlashPrefixedWindowsDrive(candidate);
}

export const layer = Layer.effect(
  ViewedImageSnapshot,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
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
    const platform = yield* HostProcess.Platform;

    const capture = Effect.fnUntraced(function* (
      threadId: ThreadId,
      rawPath: string,
      timedOut: { value: boolean },
    ) {
      const resolved = yield* resolveCanonicalMediaFilePath(
        rawPath,
        Effect.gen(function* () {
          const thread = yield* projections.findThread(threadId);
          if (thread === null) return undefined;
          return (
            thread.worktreePath ??
            Option.getOrUndefined(yield* projectStore.get(thread.projectId))?.workspaceRoot
          );
        }),
      ).pipe(Effect.provideContext(mediaContext));
      if (resolved === null) return;

      const snapshotPath = viewedImageSnapshotPath({
        attachmentsDir: config.attachmentsDir,
        threadId,
        requestedPath: resolved.requestedPath,
        platform,
        path,
      });
      if (snapshotPath === null) return;

      const bytes = yield* openMediaFile(resolved.canonicalFile).pipe(
        Effect.flatMap((file) =>
          file === null || file.info.size === 0n || file.info.size > BigInt(SNAPSHOT_MAX_BYTES)
            ? Effect.succeed(null)
            : Effect.promise(() => file.handle.readFile().catch(() => null)),
        ),
        Effect.scoped,
      );
      if (
        bytes === null ||
        bytes.byteLength === 0 ||
        bytes.byteLength > SNAPSHOT_MAX_BYTES ||
        timedOut.value
      ) {
        return;
      }

      yield* fs.makeDirectory(path.dirname(snapshotPath), { recursive: true });
      const tempPath = `${snapshotPath}.${yield* random.uuidV4()}.part`;
      const cleanup = fs.remove(tempPath).pipe(Effect.ignore);
      yield* fs.writeFile(tempPath, bytes).pipe(
        Effect.andThen(
          Effect.suspend(() => (timedOut.value ? cleanup : fs.rename(tempPath, snapshotPath))),
        ),
        Effect.onError(() => cleanup),
      );
    });

    return {
      snapshot: Effect.fn("ViewedImageSnapshot.snapshot")(function* (threadId, viewedImagePath) {
        const normalizedPath = normalizeViewedImagePath(viewedImagePath);
        if (normalizedPath === null) return;
        const timedOut = { value: false };
        const fiber = yield* capture(threadId, normalizedPath, timedOut).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) => Effect.logDebug("Failed to snapshot viewed image", { threadId, cause }),
          ),
          Effect.orDie,
          Effect.forkIn(scope),
        );
        if (Option.isNone(yield* Fiber.await(fiber).pipe(Effect.timeoutOption(SNAPSHOT_TIMEOUT)))) {
          timedOut.value = true;
          yield* Fiber.interrupt(fiber).pipe(Effect.forkIn(scope));
        }
      }),
      deleteThread: Effect.fn("ViewedImageSnapshot.deleteThread")(function* (threadId) {
        const dir = viewedImageThreadDir(config.attachmentsDir, threadId);
        if (dir !== null)
          yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
      }),
    };
  }),
);
