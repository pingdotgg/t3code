// oxlint-disable effecttsgo/node-builtin-import -- contained reads and writes open with O_NOFOLLOW and O_NONBLOCK, which Effect's FileSystem cannot pass
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
} from "@t3tools/contracts/filesystem";
import type {
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts/project";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
// A file that was opened below the read limit can grow past it while somebody types.
const SAVE_COMPARE_MAX_BYTES = 8 * PROJECT_READ_FILE_MAX_BYTES;
// Reading a file whose bytes never arrive (macOS evicted it to iCloud and the sync is stalled) holds a
// libuv pool thread until the OS answers; no timeout or interruption frees it. Two lanes leave half of
// the default four-thread pool to the rest of the server.
const FILE_READ_LANES = 2;
const FILE_READ_TIMEOUT = "10 seconds";
const decodeBase64 = Schema.decodeUnknownSync(Schema.Uint8ArrayFromBase64);

// NTFS reaches .git through trailing dots/spaces, stream suffixes and GIT~1; compare uppercased names.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

// Windows' native realpath fails with UNKNOWN on some FUSE drives (rclone over WinFsp)
// whose files open fine; Node's JS realpath walks the path with lstat and resolves them.
const realpathWithFallback = (target: string) =>
  NodeFSP.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return new Promise<string>((resolve, reject) =>
      NodeFS.realpath(target, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
    );
  });

export const Realpath = Context.Reference<(target: string) => Promise<string>>(
  "t3/workspace/WorkspaceFileSystem/Realpath",
  {
    defaultValue: () => realpathWithFallback,
  },
);

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceFileChangedError extends Schema.TaggedError<WorkspaceFileChangedError>()(
  "WorkspaceFileChangedError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' changed on disk and was not written: ${this.resolvedPath}`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspaceFileChangedError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const UTF8_BOM = "\uFEFF";

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    // O_NONBLOCK keeps a FIFO with no writer from hanging the save.
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

async function readStart(handle: NodeFSP.FileHandle, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function restoreStart(
  handle: NodeFSP.FileHandle,
  size: number,
  bytes: Buffer,
): Promise<void> {
  // First, so that the space the failed write took is free again.
  await handle.truncate(size);
  let offset = 0;
  while (offset < bytes.length) {
    offset += (await handle.write(bytes, offset, bytes.length - offset, offset)).bytesWritten;
  }
}

class SaveRecoveryError extends Schema.TaggedError<SaveRecoveryError>()("SaveRecoveryError", {
  recordPath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to recover the save recorded in '${this.recordPath}'.`;
  }
}

const SaveRecordHeader = Schema.fromJsonString(
  Schema.Struct({
    cwd: Schema.String,
    relativePath: Schema.String,
    filePath: Schema.String,
    oldLength: Schema.Number,
    newLength: Schema.Number,
  }),
);
const encodeSaveRecordHeader = Schema.encodeSync(SaveRecordHeader);
const decodeSaveRecordHeader = Schema.decodeUnknownSync(SaveRecordHeader);

interface SaveRecordTarget {
  readonly recordPath: string;
  readonly cwd: string;
  readonly relativePath: string;
}

// False means there is no record, and nothing of it is left on the disk.
// Not synced: what a killed process wrote stays readable, and waiting for the disk would slow autosave.
async function writeSaveRecord(
  { recordPath, cwd, relativePath }: SaveRecordTarget,
  filePath: string,
  oldText: Buffer,
  newText: Buffer,
): Promise<boolean> {
  const header = encodeSaveRecordHeader({
    cwd,
    relativePath,
    filePath,
    oldLength: oldText.length,
    newLength: newText.length,
  });
  const parts = [Buffer.from(`${header}\n`), oldText, newText];
  try {
    const record = await NodeFSP.open(recordPath, "wx", 0o600).catch(
      async (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        await NodeFSP.mkdir(NodePath.dirname(recordPath), { recursive: true });
        return NodeFSP.open(recordPath, "wx", 0o600);
      },
    );
    let written: number;
    try {
      written = (await record.writev(parts)).bytesWritten;
    } finally {
      await record.close();
    }
    if (written === parts.reduce((total, part) => total + part.length, 0)) return true;
  } catch {
    // The save goes ahead without a record.
  }
  await NodeFSP.unlink(recordPath).catch(() => undefined);
  return false;
}

async function readSaveRecord(recordPath: string) {
  const bytes = await NodeFSP.readFile(recordPath);
  const headerEnd = bytes.indexOf("\n");
  // Cut off itself, so the save had not touched the file yet.
  if (headerEnd < 0) return null;
  const header = decodeSaveRecordHeader(bytes.toString("utf8", 0, headerEnd));
  const texts = bytes.subarray(headerEnd + 1);
  if (texts.length !== header.oldLength + header.newLength) return null;
  return {
    ...header,
    oldText: texts.subarray(0, header.oldLength),
    newText: texts.subarray(header.oldLength),
  };
}

// Puts the old text back only where the file is exactly what a cut-off save leaves: the start of the
// new text, then the rest of the old. Anything else is a finished save or somebody's later change.
async function undoCutOffSave(
  record: NonNullable<Awaited<ReturnType<typeof readSaveRecord>>>,
): Promise<void> {
  const { filePath, oldText, newText } = record;
  const size = oldText.length;
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDWR | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < size || info.size > Math.max(size, newText.length)) return;
    const current = await readStart(handle, info.size);
    let written = 0;
    while (written < newText.length && current[written] === newText[written]) written++;
    const finished = written === newText.length && info.size === newText.length;
    if (
      finished ||
      current.equals(oldText) ||
      !current.subarray(written).equals(oldText.subarray(written))
    ) {
      return;
    }
    await restoreStart(handle, size, oldText);
  } finally {
    await handle.close();
  }
}

// Writes in place: a full disk still takes a save that does not grow the file, and hard links,
// permissions and mounts of the file stay. `compared` is the text just read from the file, which
// saves reading it again. A server killed partway finds the old text in the record on its next start.
async function replaceContents(
  filePath: string,
  contents: string | Uint8Array,
  compared: ProjectReadFileResult | null,
  recordTarget: SaveRecordTarget | null,
): Promise<void> {
  const handle = await NodeFSP.open(
    filePath,
    // No O_TRUNC: a write that fails partway has to leave the old text.
    // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
    NodeFS.constants.O_RDWR | NodeFS.constants.O_CREAT | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const { size } = await handle.stat();
    const length = Buffer.byteLength(contents);
    // Recovery needs the whole old text, to tell a cut-off save from a later change.
    const recordable =
      recordTarget !== null && size > 0 && Math.max(size, length) <= SAVE_COMPARE_MAX_BYTES;
    let overwritten: Buffer;
    if (compared?.byteLength === size) {
      overwritten = Buffer.from(compared.contents);
      // Reading a file as text decoded its BOM away.
      if (overwritten.length < size) overwritten = Buffer.from(UTF8_BOM + compared.contents);
    } else {
      overwritten = await readStart(handle, recordable ? size : Math.min(size, length));
    }
    const recorded =
      recordable &&
      (await writeSaveRecord(recordTarget, filePath, overwritten, Buffer.from(contents)));
    const removeRecord = async () => {
      if (recorded) await NodeFSP.unlink(recordTarget.recordPath).catch(() => undefined);
    };
    try {
      await NodeFSP.writeFile(handle, contents);
      if (size > length) await handle.truncate(length);
    } catch (error) {
      // First, since it can hold the space that the old text or the save needs.
      await removeRecord();
      // A copy-on-write file system can need free space for this too.
      await restoreStart(handle, size, overwritten).catch((restoreError) => {
        throw new AggregateError(
          [error, restoreError],
          "The write failed and the old text could not be put back, so the file may hold part of the new text.",
          { cause: error },
        );
      });
      const { code } = error as NodeJS.ErrnoException;
      if (recorded && (code === "ENOSPC" || code === "EDQUOT")) {
        return await replaceContents(filePath, contents, compared, null);
      }
      throw error;
    }
    await removeRecord();
  } finally {
    await handle.close();
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const saveRecordsDir = path.join(stateDir, "unfinished-saves");
  const runId = SecureRandom.uuidV4Unsafe();

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const readLanes = yield* Semaphore.make(FILE_READ_LANES);

  // The read runs detached, so one the caller stopped waiting for keeps its lane until the OS call returns.
  const inReadLane = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      restore(readLanes.take(1)).pipe(
        Effect.andThen(Effect.forkDetach(Effect.ensuring(read, readLanes.release(1)))),
        Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
      ),
    ).pipe(Effect.timeout(FILE_READ_TIMEOUT));

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(expandedPath) || isNetworkPath(expandedPath)) return null;
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    // Server state files answer like missing paths, as readFile refuses them.
    if (stat._tag === "None" || (yield* isServerInternalPath(expandedPath))) return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* inReadLane(
        Effect.tryPromise({
          try: async () => {
            const handle = await NodeFSP.open(
              expandedPath,
              NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
            );
            try {
              if (!(await handle.stat()).isFile()) return undefined;
              const buffer = Buffer.alloc(512);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              return fileHeaderMimeType(buffer.subarray(0, bytesRead));
            } finally {
              await handle.close();
            }
          },
          catch: () => undefined,
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  /**
   * `filesystem:read` covers the whole OS account, so a workspace-relative path
   * may follow a link out of the root, and an absolute or `~/` path reads a host
   * file in place. A network path must stay inside the root, since Windows signs
   * in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
  ) {
    const resolveRealpath = yield* Realpath;
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      isNetworkPath(hostPath) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => resolveRealpath(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      return { relativePath: requestedPath, realTargetPath, outsideRoot: false };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => resolveRealpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null, outsideRoot: false };
    }
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await resolveRealpath(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // A link out of the workspace reads like an absolute path would; writes still refuse it.
    const outsideRoot = !isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath);
    if (outsideRoot && isNetworkPath(resolved.realTargetPath)) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolved.realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
      outsideRoot,
    };
  });

  const readTarget = Effect.fn("WorkspaceFileSystem.readTarget")(function* (
    input: ProjectReadFileInput,
    target: Effect.Success<ReturnType<typeof resolveReadTarget>>,
    maxBytes: number,
  ) {
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (yield* isServerInternalPath(realTargetPath)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    const read = Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking opens prevent FIFO hangs before stat rejects them; Windows lacks the flag.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          if (handle === null) return absentResult;
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, maxBytes);
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "read",
                  cause,
                }),
            });
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          const fileBytes = buffer.subarray(0, offset);
          const truncated = stat.size > maxBytes;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          const base64 = input.encoding === "base64";
          if (!base64 && fileBytes.includes(0)) return yield* binaryFileError();
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              base64
                ? fileBytes.toString("base64")
                : new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, {
                    stream: truncated,
                  }),
            catch: binaryFileError,
          });
          return {
            relativePath: target.relativePath,
            contents,
            byteLength: truncated ? stat.size : offset,
            truncated,
            ...(target.outsideRoot ? { readOnly: true } : {}),
          };
        }),
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
    return yield* inReadLane(read).pipe(
      Effect.catchTags({
        TimeoutError: (cause) =>
          Effect.fail(
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "read",
              cause,
            }),
          ),
      }),
    );
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    return yield* readTarget(input, target, PROJECT_READ_FILE_MAX_BYTES);
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: ProjectWriteFileInput,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  const writeTarget = Effect.fn("WorkspaceFileSystem.writeTarget")(function* (
    input: ProjectWriteFileInput,
    target: { readonly relativePath: string; readonly realTargetPath: string },
    replacesFile: boolean,
  ) {
    const realTargetPath = target.realTargetPath;
    const base64 = input.encoding === "base64";
    // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
    const keepsBom =
      !base64 &&
      replacesFile &&
      !input.contents.startsWith(UTF8_BOM) &&
      (yield* Effect.promise(() => startsWithUtf8Bom(realTargetPath)));
    const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;

    let compared: ProjectReadFileResult | null = null;
    if (input.ifRevisions !== undefined) {
      // The text to write is fine too: another client, or a save whose answer got lost, wrote it.
      const accepted = [...input.ifRevisions, fileContentRevision(input.contents)];
      compared = yield* readTarget(
        { ...input, allowMissing: true },
        { ...target, outsideRoot: false },
        SAVE_COMPARE_MAX_BYTES,
      ).pipe(Effect.catchTags({ WorkspaceBinaryFileError: () => Effect.succeed(null) }));
      if (
        compared === null ||
        compared.exists === false ||
        compared.truncated ||
        !accepted.includes(fileContentRevision(compared.contents))
      ) {
        return yield* new WorkspaceFileChangedError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
        });
      }
    }

    yield* fileSystem.makeDirectory(path.dirname(realTargetPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: path.dirname(realTargetPath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    const recordTarget = {
      recordPath: path.join(saveRecordsDir, `${runId}.${SecureRandom.uuidV4Unsafe()}`),
      cwd: input.cwd,
      relativePath: input.relativePath,
    };
    yield* Effect.tryPromise({
      try: () =>
        base64
          ? // `compared` holds base64 text here, not what is in the file.
            replaceContents(realTargetPath, decodeBase64(input.contents), null, recordTarget)
          : replaceContents(realTargetPath, contents, compared, recordTarget),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          operationPath: realTargetPath,
          operation: "write-file",
          cause,
        }),
      // An interrupted write goes on in the OS, so the lock is kept until it is done.
    }).pipe(Effect.uninterruptible);
    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (!replacesFile) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    return { relativePath: target.relativePath };
  });

  // One at a time per file: two saves made from the same text must not both replace it. Hard links
  // are one file under several paths, so those saves also take turns on the inode. The path lock
  // always comes first, so the two cannot deadlock.
  const writeLocks = yield* KeyedLock.make<string>();
  const inodeLocks = yield* KeyedLock.make<string>();
  const saveTarget = Effect.fn("WorkspaceFileSystem.saveTarget")(function* (
    input: ProjectWriteFileInput,
    target: { readonly relativePath: string; readonly realTargetPath: string },
  ) {
    const info = yield* fileSystem.stat(target.realTargetPath).pipe(Effect.option);
    const write = writeTarget(input, target, Option.isSome(info));
    if (Option.isNone(info)) return yield* write;
    const { dev, ino, nlink } = info.value;
    if (Option.isNone(ino) || Option.getOrElse(nlink, () => 1n) <= 1n) return yield* write;
    return yield* inodeLocks.withLock(`${dev}:${ino.value}`, write);
  });
  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const save = writeLocks.withLock(target.realTargetPath, saveTarget(input, target));
    // Runs detached, so a client that disconnects does not wait for a disk that hangs. Until the
    // write starts, its interrupt still stops the save.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.forkDetach(save).pipe(
        Effect.flatMap((fiber) =>
          restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() => Effect.forkDetach(Fiber.interrupt(fiber))),
          ),
        ),
      ),
    );
  });

  const recoverSave = Effect.fn("WorkspaceFileSystem.recoverSave")(function* (recordPath: string) {
    const attempt = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) => new SaveRecoveryError({ recordPath, cause }),
      });
    const record = yield* attempt(() => readSaveRecord(recordPath));
    if (record) {
      const { cwd, relativePath, filePath } = record;
      yield* knownWorkspaces.assertContains(cwd);
      // A link made since the save can lead somewhere else, where this write is not allowed.
      const target = yield* resolveWriteTarget({ cwd, relativePath, contents: "" }).pipe(
        Effect.catchTags({
          WorkspaceFilePathEscapeError: () => Effect.succeed(null),
          WorkspacePathOutsideRootError: () => Effect.succeed(null),
        }),
      );
      if (target?.realTargetPath === filePath) {
        yield* writeLocks.withLock(
          filePath,
          attempt(() => undoCutOffSave(record)).pipe(Effect.uninterruptible),
        );
      }
    }
    yield* attempt(() => NodeFSP.unlink(recordPath));
  });
  // Only one server runs on a state directory, so every record of another run is from a dead one.
  // In the background: a file on a disk that hangs must not hold up the start.
  yield* fileSystem.readDirectory(saveRecordsDir).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(
        names.filter((name) => !name.startsWith(runId)),
        (name) =>
          recoverSave(path.join(saveRecordsDir, name)).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not check a file whose save was cut off.", { cause }),
            ),
          ),
        { discard: true },
      ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  return WorkspaceFileSystem.of({ getMetadata, readFile, writeFile });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
