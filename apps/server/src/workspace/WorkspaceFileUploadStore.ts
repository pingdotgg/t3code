// @effect-diagnostics nodeBuiltinImport:off -- exclusive open, statfs, link/rename and partial-write loops require node:fs boundaries.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { ProjectUploadConflictMode } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as KnownWorkspaces from "./KnownWorkspaces.ts";
import type * as WorkspaceEntries from "./WorkspaceEntries.ts";
import {
  isInsideRealRoot,
  type makeResolveWriteTarget,
  type ResolvedWorkspaceWriteTarget,
} from "./WorkspaceWriteTarget.ts";

const UPLOAD_FREE_SPACE_RESERVE_BYTES = 1024 * 1024 * 1024;

export interface WorkspaceUploadStoreClaims {
  readonly uploadId: string;
  readonly cwd: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly conflictMode: ProjectUploadConflictMode;
  readonly expiresAt: number;
}

export type StoreWorkspaceUploadResult =
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly status: number; readonly detail: string };

class WorkspaceUploadStoreError extends Schema.TaggedError<WorkspaceUploadStoreError>()(
  "WorkspaceUploadStoreError",
  { cause: Schema.Defect() },
) {}

type PublishPartFileResult =
  | { readonly ok: true; readonly existedBefore: boolean }
  | { readonly ok: false; readonly status: number; readonly detail: string };

const createUploadDiskSpaceTracker = () => {
  const claimedByDevice = new Map<string, number>();
  const claimedBytes = (deviceKey: string) => claimedByDevice.get(deviceKey) ?? 0;

  return (directory: string, sizeBytes: number) =>
    Effect.acquireRelease(
      Effect.promise(() =>
        Promise.all([
          NodeFSP.statfs(directory).then(
            (disk) => disk.bavail * disk.bsize,
            () => Number.POSITIVE_INFINITY,
          ),
          NodeFSP.stat(directory).then(
            (info) => String(info.dev),
            () => directory,
          ),
        ]),
      ).pipe(
        Effect.map(([freeBytes, deviceKey]) => {
          const claimed = claimedBytes(deviceKey);
          if (freeBytes < UPLOAD_FREE_SPACE_RESERVE_BYTES + claimed + sizeBytes) {
            return null;
          }
          claimedByDevice.set(deviceKey, claimed + sizeBytes);
          return deviceKey;
        }),
      ),
      (reservedDeviceKey) =>
        Effect.sync(() => {
          if (reservedDeviceKey === null) return;
          const next = claimedBytes(reservedDeviceKey) - sizeBytes;
          if (next <= 0) claimedByDevice.delete(reservedDeviceKey);
          else claimedByDevice.set(reservedDeviceKey, next);
        }),
    );
};

const verifyDirectoryChainHasNoSymlinks = async (
  path: Path.Path,
  realWorkspaceRoot: string,
  targetDir: string,
): Promise<boolean> => {
  const relative = path.relative(realWorkspaceRoot, targetDir);
  if (relative === "") return true;
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    return false;
  }
  const segments = relative.split(path.sep).filter(Boolean);
  let current = realWorkspaceRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = await NodeFSP.lstat(current).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
};

const writeChunkAll = (handle: NodeFSP.FileHandle, chunk: Uint8Array) =>
  Effect.tryPromise({
    try: async () => {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new Error("Short write to upload temporary file.");
        offset += bytesWritten;
      }
      return true;
    },
    catch: (cause) => new WorkspaceUploadStoreError({ cause }),
  });

const writeStreamToPartFile = (
  partPath: string,
  expectedBytes: number,
  bodyStream: Stream.Stream<Uint8Array, WorkspaceUploadStoreError>,
) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        NodeFSP.open(
          partPath,
          NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_EXCL |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
          0o666,
        ),
      catch: (cause) => new WorkspaceUploadStoreError({ cause }),
    }),
    (handle) =>
      Effect.gen(function* () {
        let receivedBytes = 0;
        yield* Stream.runForEachWhile(bodyStream, (chunk) => {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > expectedBytes) return Effect.succeed(false);
          if (chunk.byteLength === 0) return Effect.succeed(true);
          return writeChunkAll(handle, chunk);
        });
        return receivedBytes;
      }),
    (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
  );

const linkOrCopyExclusive = async (
  partPath: string,
  realTargetPath: string,
): Promise<PublishPartFileResult> => {
  try {
    await NodeFSP.link(partPath, realTargetPath);
    return { ok: true, existedBefore: false };
  } catch (linkError) {
    if ((linkError as NodeJS.ErrnoException).code === "EEXIST") {
      return { ok: false, status: 409, detail: "Target file already exists." };
    }
    try {
      await NodeFSP.copyFile(partPath, realTargetPath, NodeFS.constants.COPYFILE_EXCL);
      return { ok: true, existedBefore: false };
    } catch (copyError) {
      if ((copyError as NodeJS.ErrnoException).code === "EEXIST") {
        return { ok: false, status: 409, detail: "Target file already exists." };
      }
      throw copyError;
    }
  }
};

const publishPartFile = (input: {
  readonly partPath: string;
  readonly realTargetPath: string;
  readonly conflictMode: ProjectUploadConflictMode;
}) =>
  Effect.tryPromise({
    try: async (): Promise<PublishPartFileResult> => {
      const existingStat = await NodeFSP.lstat(input.realTargetPath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (existingStat?.isDirectory()) {
        return { ok: false, status: 409, detail: "Cannot overwrite a directory with a file." };
      }
      if (existingStat?.isSymbolicLink()) {
        return { ok: false, status: 400, detail: "Refusing to write through a symbolic link." };
      }
      if (existingStat !== null && !existingStat.isFile()) {
        return { ok: false, status: 409, detail: "Target path is not a regular file." };
      }
      if (input.conflictMode !== "overwrite") {
        if (existingStat !== null) {
          return { ok: false, status: 409, detail: "Target file already exists." };
        }
        return linkOrCopyExclusive(input.partPath, input.realTargetPath);
      }
      try {
        await NodeFSP.rename(input.partPath, input.realTargetPath);
        return { ok: true, existedBefore: existingStat !== null };
      } catch (renameError) {
        const code = (renameError as NodeJS.ErrnoException).code;
        if (code === "EISDIR" || code === "ENOTDIR") {
          return { ok: false, status: 409, detail: "Cannot overwrite a directory with a file." };
        }
        throw renameError;
      }
    },
    catch: (cause) => new WorkspaceUploadStoreError({ cause }),
  });

export const makeWorkspaceUploadStore = (deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly knownWorkspaces: KnownWorkspaces.KnownWorkspaces["Service"];
  readonly workspaceEntries: WorkspaceEntries.WorkspaceEntries["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly writeTargets: ReturnType<typeof makeResolveWriteTarget>;
  readonly beginUploadExecution: (
    realTargetPath: string,
    claims: WorkspaceUploadStoreClaims,
  ) => Effect.Effect<boolean>;
  readonly finishUploadExecution: (
    realTargetPath: string,
    claims: WorkspaceUploadStoreClaims,
  ) => Effect.Effect<void>;
}) => {
  const {
    fileSystem,
    path,
    knownWorkspaces,
    workspaceEntries,
    random,
    writeTargets: { resolveWriteTarget, inspectWriteTargetCollision, isDisallowedWritePath },
    beginUploadExecution,
    finishUploadExecution,
  } = deps;
  const reserveDiskSpace = createUploadDiskSpaceTracker();

  const preflightUploadTarget = Effect.fn("WorkspaceUploadStore.preflightUploadTarget")(function* (
    claims: WorkspaceUploadStoreClaims,
  ) {
    return yield* Effect.gen(function* () {
      yield* knownWorkspaces.assertContains(claims.cwd);
      const target = yield* resolveWriteTarget({
        cwd: claims.cwd,
        relativePath: claims.relativePath,
      });
      const collision = yield* inspectWriteTargetCollision({ cwd: claims.cwd, target });
      return { ok: true as const, target, collision };
    }).pipe(
      Effect.catchTags({
        UnknownWorkspaceError: () =>
          Effect.succeed({
            ok: false as const,
            status: 403,
            detail: "Workspace is not registered for writes.",
          }),
        WorkspacePathOutsideRootError: () =>
          Effect.succeed({
            ok: false as const,
            status: 403,
            detail: "Upload target resolves outside the workspace root.",
          }),
        WorkspaceFilePathEscapeError: () =>
          Effect.succeed({
            ok: false as const,
            status: 403,
            detail: "Upload target resolves outside an allowed workspace path.",
          }),
        WorkspaceUploadDirectoryCollisionError: (error) =>
          Effect.succeed({ ok: false as const, status: 409, detail: error.message }),
        WorkspacePathNotFileError: () =>
          Effect.succeed({
            ok: false as const,
            status: 409,
            detail: "Target path is not a regular file.",
          }),
        WorkspaceFileSystemOperationError: () =>
          Effect.succeed({
            ok: false as const,
            status: 500,
            detail: "Failed to resolve workspace upload target.",
          }),
      }),
    );
  });

  const validateRealTargetDirectory = Effect.fn("WorkspaceUploadStore.validateRealTargetDirectory")(
    function* (
      claims: WorkspaceUploadStoreClaims,
      target: ResolvedWorkspaceWriteTarget,
      targetDir: string,
    ) {
      const [realTargetDir, noSymlinks] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            NodeFSP.realpath(targetDir),
            verifyDirectoryChainHasNoSymlinks(path, target.realWorkspaceRoot, targetDir),
          ]),
        catch: (cause) => new WorkspaceUploadStoreError({ cause }),
      });
      const realLeafFile = path.join(realTargetDir, path.basename(target.realTargetPath));
      const checkContext = {
        cwd: claims.cwd,
        relativePath: claims.relativePath,
        realTargetPath: realLeafFile,
      };
      if (
        !noSymlinks ||
        !isInsideRealRoot(path, target.realWorkspaceRoot, realTargetDir) ||
        (yield* isDisallowedWritePath(checkContext, realLeafFile))
      ) {
        return null;
      }
      return realLeafFile;
    },
  );

  const persistPartToTarget = Effect.fn("WorkspaceUploadStore.persistPartToTarget")(
    function* (input: {
      readonly claims: WorkspaceUploadStoreClaims;
      readonly target: ResolvedWorkspaceWriteTarget;
      readonly targetDir: string;
      readonly partPath: string;
      readonly bodyStream: Stream.Stream<Uint8Array, WorkspaceUploadStoreError>;
    }) {
      const { claims, target, targetDir, partPath, bodyStream } = input;
      yield* fileSystem.makeDirectory(targetDir, { recursive: true });
      const initialRealLeaf = yield* validateRealTargetDirectory(claims, target, targetDir);
      if (initialRealLeaf === null) {
        return {
          ok: false,
          status: 403,
          detail: "Upload target directory resolves outside an allowed workspace path.",
        } satisfies StoreWorkspaceUploadResult;
      }
      if (claims.sizeBytes > 0 && (yield* reserveDiskSpace(targetDir, claims.sizeBytes)) === null) {
        return {
          ok: false,
          status: 507,
          detail: "Not enough disk space for this file.",
        } satisfies StoreWorkspaceUploadResult;
      }
      const receivedBytes = yield* writeStreamToPartFile(partPath, claims.sizeBytes, bodyStream);
      if (receivedBytes !== claims.sizeBytes) {
        return {
          ok: false,
          status: 400,
          detail: `Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`,
        } satisfies StoreWorkspaceUploadResult;
      }
      const recheckedRealLeaf = yield* validateRealTargetDirectory(claims, target, targetDir);
      if (recheckedRealLeaf === null || recheckedRealLeaf !== initialRealLeaf) {
        return {
          ok: false,
          status: 403,
          detail: "Upload target directory changed during transfer.",
        } satisfies StoreWorkspaceUploadResult;
      }
      const published = yield* publishPartFile({
        partPath,
        realTargetPath: recheckedRealLeaf,
        conflictMode: claims.conflictMode,
      });
      if (!published.ok) return published satisfies StoreWorkspaceUploadResult;
      if (!published.existedBefore) yield* workspaceEntries.refresh(claims.cwd);
      return { ok: true, relativePath: target.relativePath } satisfies StoreWorkspaceUploadResult;
    },
  );

  return Effect.fn("WorkspaceFileSystem.storeUpload")(function* (
    claims: WorkspaceUploadStoreClaims,
    body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
  ): Effect.fn.Return<StoreWorkspaceUploadResult> {
    if (body instanceof Uint8Array && body.byteLength !== claims.sizeBytes) {
      return {
        ok: false,
        status: 400,
        detail: `Body was ${body.byteLength} bytes, expected ${claims.sizeBytes}.`,
      };
    }
    const preflight = yield* preflightUploadTarget(claims);
    if (!preflight.ok) return preflight;
    const { target, collision } = preflight;
    if (!(yield* beginUploadExecution(target.realTargetPath, claims))) {
      return { ok: false, status: 409, detail: "Upload token has already been used." };
    }
    const finalizeExecution = finishUploadExecution(target.realTargetPath, claims);
    if (collision.kind === "existing-file" && claims.conflictMode !== "overwrite") {
      yield* finalizeExecution;
      return { ok: false, status: 409, detail: "Target file already exists." };
    }
    const partId = yield* random.uuidV4();
    const targetDir = path.dirname(target.realTargetPath);
    const partPath = path.join(targetDir, `.t3-upload-${partId}.part`);
    const bodyStream: Stream.Stream<Uint8Array, WorkspaceUploadStoreError> =
      body instanceof Uint8Array
        ? Stream.make(body)
        : Stream.mapError(body, (cause) => new WorkspaceUploadStoreError({ cause }));

    return yield* persistPartToTarget({ claims, target, targetDir, partPath, bodyStream }).pipe(
      Effect.scoped,
      Effect.catch((cause) =>
        Effect.logError("Failed to persist workspace file upload.", {
          uploadId: claims.uploadId,
          relativePath: claims.relativePath,
          cause,
        }).pipe(
          Effect.as({
            ok: false as const,
            status: 500,
            detail: "Failed to persist workspace upload.",
          }),
        ),
      ),
      Effect.ensuring(
        Effect.all(
          [finalizeExecution, fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)],
          {
            discard: true,
          },
        ),
      ),
    );
  });
};
