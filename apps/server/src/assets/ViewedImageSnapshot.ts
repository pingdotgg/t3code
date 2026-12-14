import type { ThreadId } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { isNetworkPath, stripSlashPrefixedWindowsDrive } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import {
  createDeterministicAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { openMediaFile, realPathWithoutNativeResolver } from "./MediaFile.ts";

const VIEWED_IMAGES_SUBDIR = "viewed-images";
const SNAPSHOT_TIMEOUT = "1 second";
const SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;

function viewedImageThreadDir(
  attachmentsDir: string,
  threadId: string,
  path: Path.Path,
): string | null {
  const segment = toSafeThreadAttachmentSegment(threadId);
  return segment === null ? null : path.join(attachmentsDir, VIEWED_IMAGES_SUBDIR, segment);
}

export function viewedImageSnapshotPath(input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly requestedPath: string;
  readonly platform: string;
  readonly path: Path.Path;
}): string | null {
  const dir = viewedImageThreadDir(input.attachmentsDir, input.threadId, input.path);
  const resolved = input.path.resolve(input.requestedPath);
  if (
    dir === null ||
    !hostPreviewMimeTypeFromExtension(input.path.extname(resolved))?.startsWith("image/")
  ) {
    return null;
  }
  const key = input.platform === "win32" ? resolved.toLowerCase() : resolved;
  const fileId = createDeterministicAttachmentId(input.threadId, `viewed-image:${key}`);
  return fileId === null ? null : input.path.join(dir, fileId, input.path.basename(resolved));
}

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

export const snapshotViewedImage = Effect.fn("ViewedImageSnapshot.snapshot")(function* (input: {
  readonly threadId: ThreadId;
  readonly viewedImagePath: string;
  readonly scope: Scope.Scope;
  readonly resolveWorkspaceRoot: Effect.Effect<string | undefined>;
}) {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const normalizedPath = normalizeViewedImagePath(input.viewedImagePath);
  if (
    normalizedPath === null ||
    Option.isNone(config) ||
    Option.isNone(fs) ||
    Option.isNone(path) ||
    Option.isNone(random)
  ) {
    return;
  }
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const expand = Effect.fnUntraced(function* (raw: string) {
    const hostPath = Option.isSome(spawner)
      ? yield* toHostDrivePath(raw).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
        )
      : raw;
    return expandHomePath(hostPath, home);
  });

  const timedOut = { value: false };
  const capture = Effect.gen(function* () {
    let requestedPath = yield* expand(normalizedPath);
    const relative = !path.value.isAbsolute(requestedPath);
    let workspaceRoot: string | undefined;
    if (relative || isNetworkPath(requestedPath)) {
      const root = (yield* input.resolveWorkspaceRoot)?.trim();
      if (root) workspaceRoot = path.value.resolve(yield* expand(root));
    }
    if (relative) {
      if (!workspaceRoot) return;
      requestedPath = path.value.resolve(workspaceRoot, requestedPath);
    }
    const resolvedRequest = path.value.resolve(requestedPath);
    if (
      isNetworkPath(requestedPath) &&
      (workspaceRoot === undefined || !isWithinRoot(path.value, resolvedRequest, workspaceRoot))
    ) {
      return;
    }
    const snapshotPath = viewedImageSnapshotPath({
      attachmentsDir: config.value.attachmentsDir,
      threadId: input.threadId,
      requestedPath: resolvedRequest,
      platform,
      path: path.value,
    });
    if (snapshotPath === null) return;

    const canonical = yield* fs.value
      .realPath(resolvedRequest)
      .pipe(Effect.catch(() => realPathWithoutNativeResolver(resolvedRequest)));
    if (canonical === null) return;
    const isInternal = yield* makeIsServerInternalPath.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config.value),
      Effect.provideService(Path.Path, path.value),
    );
    if (yield* isInternal(canonical)) return;

    const bytes = yield* openMediaFile(canonical).pipe(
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
    yield* fs.value.makeDirectory(path.value.dirname(snapshotPath), { recursive: true });
    const tempPath = `${snapshotPath}.${yield* random.value.uuidV4()}.part`;
    const cleanup = fs.value.remove(tempPath).pipe(Effect.ignore);
    yield* fs.value.writeFile(tempPath, bytes).pipe(
      Effect.andThen(
        Effect.suspend(() => (timedOut.value ? cleanup : fs.value.rename(tempPath, snapshotPath))),
      ),
      Effect.onError(() => cleanup),
    );
  });

  const fiber = yield* capture.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logDebug("Failed to snapshot viewed image", { threadId: input.threadId, cause }),
    ),
    Effect.orDie,
    Effect.forkIn(input.scope),
  );
  if (Option.isNone(yield* Fiber.await(fiber).pipe(Effect.timeoutOption(SNAPSHOT_TIMEOUT)))) {
    timedOut.value = true;
    yield* Fiber.interrupt(fiber).pipe(Effect.forkIn(input.scope));
  }
});

export const deleteViewedImageSnapshots = Effect.fn("ViewedImageSnapshot.deleteThread")(function* (
  threadId: ThreadId,
) {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(fs) || Option.isNone(path)) return;
  const dir = viewedImageThreadDir(config.value.attachmentsDir, threadId, path.value);
  if (dir !== null) {
    yield* fs.value.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
  }
});
