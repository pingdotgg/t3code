// @effect-diagnostics nodeBuiltinImport:off
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectFileWatchInput,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import {
  cloneFile,
  exchangeFiles,
  type ExchangePlatform,
  hasExtendedAttributes,
  FileExchangeUnsupported,
  isFileExchangeUnsupported,
} from "./fileExchange.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";
import { tryReserveCheckout, withGitCheckoutLease, withWorkspaceLease } from "./workspaceLease.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;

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
      "watch",
      "close",
      "make-directory",
      "write-file",
      "exchange-file",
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
  { resolvedPath: Schema.String, checkoutChanged: Schema.optionalKey(Schema.Boolean) },
) {
  override get message(): string {
    return `Workspace file '${this.resolvedPath}' changed before it could be saved.`;
  }
}

export class WorkspaceFileBusyError extends Schema.TaggedError<WorkspaceFileBusyError>()(
  "WorkspaceFileBusyError",
  { resolvedPath: Schema.String },
) {
  override get message(): string {
    return "Could not confirm that the file is idle. Try again or save a copy.";
  }
}

type FileWriteGuard = (resolvedPath: string) => Effect.Effect<boolean>;

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileBusyError,
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
  WorkspaceFileChangedError,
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
    readonly watchFile: (
      input: ProjectFileWatchInput,
    ) => Stream.Stream<
      string | null,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
      canReplace?: FileWriteGuard,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const UTF8_BOM = "\uFEFF";
const bom = Buffer.from(UTF8_BOM);

async function readBytes(handle: NodeFSP.FileHandle, length: number, start = 0) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(bytes, offset, length - offset, start + offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return bytes.subarray(0, offset);
}

function changedPathAsNull(error: NodeJS.ErrnoException) {
  if (
    error.code === "ENOENT" ||
    error.code === "ENOTDIR" ||
    error.code === "EISDIR" ||
    error.code === "ELOOP"
  ) {
    return null;
  }
  throw error;
}

async function stillNamesFile(requestedPath: string, filePath: string, stat: NodeFS.BigIntStats) {
  if ((await NodeFSP.realpath(requestedPath).catch(changedPathAsNull)) !== filePath) return false;
  return matchesFileVersion(filePath, stat);
}

async function matchesFileVersion(filePath: string, stat: NodeFS.BigIntStats) {
  const current = await NodeFSP.lstat(filePath, { bigint: true }).catch(changedPathAsNull);
  return (
    current !== null &&
    current.dev === stat.dev &&
    current.ino === stat.ino &&
    current.size === stat.size &&
    current.mtimeNs === stat.mtimeNs &&
    current.ctimeNs === stat.ctimeNs
  );
}

// This only invalidates a reader. Saving still checks the bytes and checkout.
function watchVersion(stat: NodeFS.BigIntStats) {
  return NodeCrypto.createHash("sha256")
    .update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`)
    .digest("hex");
}

const checkoutProbe = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => "unavailable" as const });

// A task folder can contain several Git worktrees. Start at the resolved file.
async function fileWorktree(file: string) {
  let root = NodePath.dirname(file);
  while (true) {
    const marker = await NodeFSP.lstat(NodePath.join(root, ".git"), { bigint: true }).catch(
      changedPathAsNull,
    );
    if (marker) return { root, marker };
    const parent = NodePath.dirname(root);
    if (root === parent) return null;
    root = parent;
  }
}

function savedTextBytes(output: string) {
  if (
    output.includes("\0") ||
    !output.isWellFormed() ||
    Buffer.byteLength(output) > PROJECT_READ_FILE_MAX_BYTES
  ) {
    throw new RangeError("Saved text must be valid UTF-8 without NUL and fit the read limit.");
  }
  return Buffer.from(output);
}

class SaveRecoveryError extends Schema.TaggedError<SaveRecoveryError>()("SaveRecoveryError", {
  recoveryPath: Schema.String,
  cause: Schema.Defect(),
}) {}
const isSaveRecoveryError = Schema.is(SaveRecoveryError);

async function exchangeCheckedFile(
  platform: ExchangePlatform,
  handle: NodeFSP.FileHandle,
  stat: NodeFS.BigIntStats,
  filePath: string,
  requestedPath: string,
  bytes: Buffer,
  next: Buffer,
  checkCheckout?: () => Promise<boolean>,
) {
  const parent = NodePath.dirname(filePath);
  const name = NodePath.basename(filePath);
  // Darwin's O_NOFOLLOW_ANY also checks ancestors. On Linux anchor staging in the open directory.
  const noFollow = platform === "darwin" ? 0x20000000 : NodeFS.constants.O_NOFOLLOW;
  const directoryFlags = NodeFS.constants.O_DIRECTORY | noFollow | NodeFS.constants.O_RDONLY;
  await using directory = await NodeFSP.open(parent, directoryFlags);
  const root = platform === "linux" ? `/proc/self/fd/${directory.fd}` : parent;
  const folder = await NodeFSP.mkdtemp(NodePath.join(root, ".t3-save-"));
  // Pass only basenames to the swap. A moved staging folder must never redirect it.
  await using staging = await NodeFSP.open(folder, directoryFlags);
  const stage = NodePath.join(platform === "linux" ? `/proc/self/fd/${staging.fd}` : folder, name);
  const exchange = () => exchangeFiles(platform, staging.fd, directory.fd, name);
  let phase: "staging" | "exchanged" | "removed" = "staging";
  try {
    if (platform === "darwin") await cloneFile(handle.fd, staging.fd, name);
    await using draft = await NodeFSP.open(
      stage,
      NodeFS.constants.O_RDWR |
        noFollow |
        NodeFS.constants.O_NONBLOCK |
        (platform === "linux" ? NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL : 0),
      0o600,
    );
    const cloned = await draft.stat({ bigint: true });
    if (!cloned.isFile() || cloned.dev !== stat.dev || cloned.ino === stat.ino) {
      throw new Error("The temporary file changed.");
    }
    const matches = async (
      file: NodeFSP.FileHandle,
      path: string,
      expected: Buffer,
      version: NodeFS.BigIntStats,
    ) => {
      // Exchanging names changes ctime. Compare the bytes on the original
      // descriptor, then check that the name still points to that version.
      const current = await file.stat({ bigint: true });
      return (
        current.nlink === 1n &&
        current.mode === stat.mode &&
        current.uid === stat.uid &&
        current.gid === stat.gid &&
        current.mtimeNs === version.mtimeNs &&
        current.size === BigInt(expected.length) &&
        (await readBytes(file, expected.length)).equals(expected) &&
        (platform !== "linux" || !(await hasExtendedAttributes(file.fd))) &&
        (await matchesFileVersion(path, current))
      );
    };
    try {
      if (platform === "darwin") {
        if (!(await matches(draft, stage, bytes, cloned))) return false;
        await draft.truncate(0);
      } else {
        if (
          cloned.uid !== stat.uid ||
          cloned.gid !== stat.gid ||
          (stat.mode & 0o7000n) !== 0n ||
          (await hasExtendedAttributes(handle.fd)) ||
          (await hasExtendedAttributes(draft.fd))
        ) {
          throw new FileExchangeUnsupported({ cause: undefined });
        }
        await draft.chmod(Number(stat.mode & 0o777n));
      }
      await draft.writeFile(next);
      await draft.sync();
      const ready = await draft.stat({ bigint: true });
      if (
        !(await matches(draft, stage, next, ready)) ||
        !(await stillNamesFile(requestedPath, filePath, stat)) ||
        (checkCheckout && !(await checkCheckout()))
      ) {
        return false;
      }

      // A simple rename would discard an edit made after the last check.
      await exchange();
      phase = "exchanged";
      const draftMatches = () => matches(draft, filePath, next, ready);
      const changed =
        (await NodeFSP.realpath(requestedPath).catch(changedPathAsNull)) !== filePath ||
        !(await matches(handle, stage, bytes, stat)) ||
        (checkCheckout && !(await checkCheckout()));
      if (changed) {
        if (!(await draftMatches())) throw new Error("Both files changed.");
        await exchange();
        if (!(await matches(draft, stage, next, ready))) {
          throw new Error("The draft changed during recovery.");
        }
      }
      await NodeFSP.unlink(stage);
      phase = "removed";
      // Check the published bytes last. A success lets the phone drop its draft.
      return !changed && (await draftMatches());
    } finally {
      if (
        phase === "staging" &&
        (await matchesFileVersion(stage, await draft.stat({ bigint: true })))
      ) {
        await NodeFSP.unlink(stage);
      }
    }
  } catch (cause) {
    if (phase === "exchanged") {
      throw new SaveRecoveryError({
        recoveryPath: NodePath.join(parent, NodePath.basename(folder), name),
        cause,
      });
    }
    throw cause;
  } finally {
    // A failed rollback may have left the only copy of an outside edit here.
    if (
      phase !== "exchanged" &&
      (await matchesFileVersion(folder, await staging.stat({ bigint: true })))
    ) {
      await NodeFSP.rmdir(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
      });
    }
  }
}

async function writeExisting(
  handle: NodeFSP.FileHandle,
  filePath: string,
  requestedPath: string,
  request: Exclude<ProjectWriteFileInput, { create: object }>,
  platform: ExchangePlatform | undefined,
  checkCheckout?: () => Promise<boolean>,
) {
  // Recheck after taking the lease. The preceding save may have changed the file.
  const stat = await handle.stat({ bigint: true });
  const input =
    request.exchange?.whenIdle ?? request.exchange?.update ?? request.exchange ?? request;
  if (!input.repair && input.expectedContentSha256 === undefined) {
    const keepsBom = !input.contents.startsWith(UTF8_BOM) && (await startsWithUtf8Bom(filePath));
    if (!(await stillNamesFile(requestedPath, filePath, stat))) return false;
    const next = Buffer.from(keepsBom ? UTF8_BOM + input.contents : input.contents);
    await handle.writeFile(next);
    if (stat.size > next.length) await handle.truncate(next.length);
    return true;
  }
  if (stat.size > PROJECT_READ_FILE_MAX_BYTES) return false;
  const size = Number(stat.size);
  const bytes = await readBytes(handle, size + 1);
  if (bytes.length !== size || bytes.includes(0)) return false;
  const hasBom = bytes.subarray(0, bom.length).equals(bom);
  let contents: string;
  if (input.repair) {
    if (
      NodeBuffer.isUtf8(bytes) ||
      NodeCrypto.hash("sha256", bytes) !== input.repair.expectedBytesSha256
    ) {
      return false;
    }
    contents = input.repair.contents;
  } else {
    const text = hasBom ? bytes.subarray(bom.length) : bytes;
    if (
      !NodeBuffer.isUtf8(bytes) ||
      NodeCrypto.hash("sha256", text) !== input.expectedContentSha256
    ) {
      return false;
    }
    contents = input.contents;
  }
  const output = hasBom && !contents.startsWith(UTF8_BOM) ? UTF8_BOM + contents : contents;
  const next = savedTextBytes(output);
  if (next.equals(bytes)) {
    return (
      (!checkCheckout || (await checkCheckout())) &&
      (await stillNamesFile(requestedPath, filePath, stat))
    );
  }
  if (platform && stat.nlink === 1n && (platform === "darwin" || request.exchange)) {
    return exchangeCheckedFile(
      platform,
      handle,
      stat,
      filePath,
      requestedPath,
      bytes,
      next,
      checkCheckout,
    );
  }
  if (request.exchange) throw new FileExchangeUnsupported({ cause: undefined });
  const stillMatches = async (expected: Uint8Array, start = 0, fileSize = expected.length) => {
    const current = await handle.stat({ bigint: true });
    if (current.size !== BigInt(fileSize)) return false;
    if (!(await readBytes(handle, expected.length, start)).equals(expected)) return false;
    return await stillNamesFile(requestedPath, filePath, current);
  };

  // Leave the unchanged tail alone so readback can detect concurrent edits there.
  // Skipping the prefix could leave a gap if another writer shortens the file.
  let writeEnd = next.length;
  while (writeEnd > 0 && bytes[writeEnd - 1] === next[writeEnd - 1]) writeEnd--;

  if (!(await stillNamesFile(requestedPath, filePath, stat))) return false;
  let offset = 0;
  let length = writeEnd;
  while (offset < writeEnd) {
    if (offset > 0) {
      const original = bytes.subarray(offset, offset + length);
      if (!(await stillMatches(original, offset, Math.max(size, offset)))) return false;
    }
    const { bytesWritten } = await handle.write(next, offset, length, offset);
    if (!bytesWritten) throw new Error("File write made no progress.");
    offset += bytesWritten;
    // Check only the next overwrite. Doubling lets writes grow again while
    // keeping the total bytes rechecked linear even after many short writes.
    length = Math.min(writeEnd - offset, 2 * bytesWritten);
  }
  if (next.length < size) {
    // Truncating before checking would hide an outside edit to the old tail.
    next.copy(bytes);
    if (!(await stillMatches(bytes))) return false;
    await handle.truncate(next.length);
  }
  await handle.sync();

  // The phone can clear its draft on success. Check the bytes and path again.
  return await stillMatches(next);
}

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
    return (await readBytes(handle, bom.length)).equals(bom);
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const exchangePlatform =
    platform === "darwin" || (platform === "linux" && (yield* HostProcess.LinuxLibc) === "gnu")
      ? platform
      : undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const vcs = yield* VcsProcess.VcsProcess;

  const checkoutForFile = Effect.fn("WorkspaceFileSystem.checkoutForFile")(function* (
    file: string,
    worktree: Awaited<ReturnType<typeof fileWorktree>>,
  ) {
    if (!worktree) {
      return { value: "plain" as const, current: async () => (await fileWorktree(file)) === null };
    }
    const { root, marker } = worktree;
    const git = (args: readonly string[]) =>
      vcs.run({
        operation: "WorkspaceFileSystem.checkoutForFile",
        command: "git",
        cwd: root,
        args: [...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...args],
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      });
    const paths = yield* git(["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
    const [top, directory, ...rest] = paths.stdout.replace(/\n$/, "").split("\n");
    if (
      paths.exitCode !== 0 ||
      paths.stdoutTruncated ||
      paths.stdoutInvalidUtf8 ||
      rest.length ||
      !top ||
      !directory ||
      path.relative(root, top) !== "" ||
      !path.isAbsolute(directory) ||
      isNetworkPath(directory)
    ) {
      return null;
    }
    // Reftable leaves a static HEAD placeholder and publishes updates through tables.list.
    const table = path.join(directory, "reftable", "tables.list");
    const head = (yield* fileSystem.exists(table)) ? table : path.join(directory, "HEAD");
    const version = yield* checkoutProbe(() => NodeFSP.lstat(head, { bigint: true }));
    const metadata = yield* checkoutProbe(() => NodeFSP.stat(directory, { bigint: true }));
    const ref = yield* git(["symbolic-ref", "--quiet", "HEAD"]);
    let branch: string | null = null;
    let detached: string | undefined;
    if (ref.exitCode === 0) {
      if (ref.stdoutTruncated || ref.stdoutInvalidUtf8) return null;
      branch = /^refs\/heads\/([^\r\n]+)\n$/.exec(ref.stdout)?.[1] ?? null;
      if (!branch) return null;
    } else if (ref.exitCode === 1) {
      const commit = yield* git(["rev-parse", "--verify", "HEAD"]);
      if (commit.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\n$/.test(commit.stdout)) {
        return null;
      }
      detached = commit.stdout.trim();
    } else return null;
    const repository = NodeCrypto.hash(
      "sha256",
      [root, directory, metadata.dev, metadata.ino, detached].join("\0"),
    );
    // External Git processes do not hold our lease. Check HEAD again on both sides of the swap.
    const current = async () => {
      const latest = await fileWorktree(file);
      return (
        latest?.root === root &&
        latest.marker.dev === marker.dev &&
        latest.marker.ino === marker.ino &&
        (marker.isDirectory() || (await matchesFileVersion(path.join(root, ".git"), marker))) &&
        (await matchesFileVersion(head, version))
      );
    };
    return { value: { repository, branch }, current };
  });

  const readCheckout = Effect.fn("WorkspaceFileSystem.readCheckout")(
    function* (file: string, requested: string, stat: NodeFS.BigIntStats) {
      const worktree = yield* checkoutProbe(() => fileWorktree(file));
      const checkout = yield* checkoutForFile(file, worktree);
      if (
        !checkout ||
        !(yield* checkoutProbe(
          async () => (await checkout.current()) && (await stillNamesFile(requested, file, stat)),
        ))
      )
        return "unavailable" as const;
      return checkout.value;
    },
    Effect.orElseSucceed(() => "unavailable" as const),
  );

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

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
      mimeType = yield* Effect.tryPromise({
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
      }).pipe(Effect.orElseSucceed(() => undefined));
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
    allowRoot = false,
  ) {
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
        try: () => realpathWithFallback(absolutePath),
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

    const target =
      allowRoot && input.relativePath === "."
        ? { absolutePath: path.resolve(input.cwd), relativePath: "." }
        : yield* workspacePaths.resolveRelativePathWithinRoot({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
          });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => realpathWithFallback(path.resolve(input.cwd)),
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
                await realpathWithFallback(candidate),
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
      // The file can disappear between the initial read and the subscription.
      watchPath: resolved.realTargetPath,
      workspacePath: target.absolutePath,
      outsideRoot,
    };
  });

  const assertReadable = Effect.fn("WorkspaceFileSystem.assertReadable")(function* (
    input: Pick<ProjectReadFileInput, "cwd" | "relativePath">,
    realTargetPath: string,
    newFileName?: string,
  ) {
    if (yield* isServerInternalPath(realTargetPath, newFileName)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
  });

  const watchFile: WorkspaceFileSystem["Service"]["watchFile"] = Effect.fn(
    "WorkspaceFileSystem.watchFile",
  )(function* (input: ProjectFileWatchInput) {
    const directory = input.directory === true;
    if (directory && isNetworkPath(input.cwd)) return Stream.make(null);
    const target = yield* resolveReadTarget({ ...input, allowMissing: true }, directory);
    const file = target.watchPath;
    const requested = target.workspacePath;
    if (!file || !requested || target.outsideRoot || isNetworkPath(file)) {
      return Stream.make(null);
    }
    if (directory && (!target.realTargetPath || file.split(path.sep).includes(".git")))
      return Stream.make(null);
    yield* assertReadable(input, file);
    const name = path.basename(file);
    const watchError = (cause: unknown) =>
      new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: file,
        operationPath: file,
        operation: "watch",
        cause,
      });
    const queue = yield* Queue.sliding<void, WorkspaceFileSystemOperationError | Cause.Done>(1);
    let directoryRevision = 0;
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          // Editors replace the inode. Watch a file's parent, or a folder's direct children.
          const watcher = NodeFS.watch(directory ? file : path.dirname(file), (event, entry) => {
            if (entry !== null && (directory ? entry === ".git" : entry !== name)) return;
            // A rename can leave the same timestamps on a coarse filesystem. Check other
            // events too, but avoid listing the folder again for ordinary in-place writes.
            if (directory && (event === "rename" || entry === null)) directoryRevision++;
            Queue.offerUnsafe(queue, undefined);
          });
          watcher.on("error", (cause) =>
            Queue.failCauseUnsafe(queue, Cause.fail(watchError(cause))),
          );
          watcher.on("close", () => Queue.endUnsafe(queue));
          return watcher;
        },
        catch: watchError,
      }),
      (watcher) => Effect.sync(() => watcher.close()),
    );
    // Read the first version after attaching. Only later events need to wait for the burst to end.
    return Stream.make(undefined).pipe(
      Stream.concat(Stream.fromQueue(queue).pipe(Stream.debounce("100 millis"))),
      Stream.mapEffect(() =>
        Effect.tryPromise({
          try: async () => {
            // Never report a version for a link or directory that has since moved.
            if ((await realpathWithFallback(requested).catch(changedPathAsNull)) !== file)
              return null;
            const stat = await NodeFSP.lstat(file, { bigint: true }).catch(changedPathAsNull);
            if (!stat || !(directory ? stat.isDirectory() : stat.isFile())) return null;
            const version = watchVersion(stat);
            return directory ? `${directoryRevision}:${version}` : version;
          },
          catch: watchError,
        }),
      ),
      Stream.changes,
    );
  }, Stream.unwrap);

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    yield* assertReadable(input, realTargetPath);

    return yield* Effect.acquireUseRelease(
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
            try: () => handle.stat({ bigint: true }),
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

          const byteLength = Number(stat.size);
          const fileBytes = yield* Effect.tryPromise({
            try: () => readBytes(handle, Math.min(byteLength, PROJECT_READ_FILE_MAX_BYTES)),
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
          const truncated = byteLength > PROJECT_READ_FILE_MAX_BYTES;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          if (fileBytes.includes(0)) return yield* binaryFileError();
          const savePath =
            !truncated && fileBytes.length === byteLength && !target.outsideRoot
              ? target.workspacePath
              : undefined;
          // Linux creates a new inode. Only offer replacement when it can keep
          // the original metadata. A failed capability probe must not block reading.
          const supportsFileExchange =
            savePath !== undefined &&
            stat.nlink === 1n &&
            (exchangePlatform === "darwin" ||
              (exchangePlatform === "linux" &&
                (stat.mode & 0o7000n) === 0n &&
                !(yield* Effect.promise(() =>
                  hasExtendedAttributes(handle.fd).catch(() => true),
                ))));
          const capabilities = {
            ...(input.includeWatchVersion && savePath && !isNetworkPath(realTargetPath)
              ? { watchVersion: watchVersion(stat) }
              : {}),
            ...(savePath && input.includeCheckout
              ? { checkout: yield* readCheckout(realTargetPath, savePath, stat) }
              : {}),
            supportsConditionalWrite: true,
            supportsCreateOnly: true,
            supportsFileExchange,
          };
          if (input.includeInvalidUtf8 && !truncated && !NodeBuffer.isUtf8(fileBytes)) {
            if (!savePath) return yield* binaryFileError();
            const writable = yield* resolveWriteTarget(input).pipe(
              Effect.mapError(binaryFileError),
            );
            if (writable.realTargetPath !== realTargetPath) return yield* binaryFileError();
            const unchanged = yield* Effect.tryPromise({
              try: async () => {
                await NodeFSP.access(realTargetPath, NodeFS.constants.W_OK);
                return stillNamesFile(savePath, realTargetPath, stat);
              },
              catch: binaryFileError,
            });
            if (!unchanged) return yield* binaryFileError();
            return {
              relativePath: target.relativePath,
              contents: "",
              byteLength,
              truncated: false,
              readOnly: true,
              ...capabilities,
              invalidUtf8Base64: fileBytes.toString("base64"),
            };
          }
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
            catch: binaryFileError,
          });
          return {
            relativePath: target.relativePath,
            contents,
            byteLength: truncated ? byteLength : fileBytes.length,
            truncated,
            ...(target.outsideRoot ? { readOnly: true } : {}),
            ...(savePath ? capabilities : {}),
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
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: Pick<ProjectWriteFileInput, "cwd" | "relativePath">,
    createOnly = false,
  ) {
    yield* knownWorkspaces.assertContains(input.cwd);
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
        if (createOnly) {
          // The sibling folder must exist. Leave the final name untouched for exclusive linking.
          const parent = await NodeFSP.realpath(path.dirname(target.absolutePath));
          return path.join(parent, path.basename(target.absolutePath));
        }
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

  const createFile = async (
    filePath: string,
    requestedPath: string,
    contents: string,
    checkCheckout?: () => Promise<boolean>,
  ) => {
    const bytes = savedTextBytes(contents);
    const parent = path.dirname(filePath);
    const requestedParent = path.dirname(requestedPath);
    if ((await NodeFSP.realpath(requestedParent)) !== parent) {
      throw new Error("The copy location changed.");
    }
    if (await NodeFSP.lstat(filePath).catch(changedPathAsNull)) return false;
    const stage = path.join(parent, `.t3-copy-${NodeCrypto.randomUUID()}.tmp`);
    await using handle = await NodeFSP.open(stage, "wx+", 0o600);
    const matchesCopy = async (name: string) => {
      const stat = await handle.stat({ bigint: true });
      return (
        stat.size === BigInt(bytes.length) &&
        (await readBytes(handle, bytes.length)).equals(bytes) &&
        (await matchesFileVersion(name, stat))
      );
    };
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      if ((await NodeFSP.realpath(requestedParent)) !== parent || !(await matchesCopy(stage))) {
        throw new Error("The copy location changed.");
      }
      if (checkCheckout && !(await checkCheckout())) return undefined;
      // link publishes all bytes at once and fails if another writer took the name.
      try {
        await NodeFSP.link(stage, filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    } finally {
      const opened = await handle.stat({ bigint: true });
      const entry = await NodeFSP.lstat(stage, { bigint: true }).catch(changedPathAsNull);
      if (entry && entry.dev === opened.dev && entry.ino === opened.ino) {
        await NodeFSP.unlink(stage);
      }
    }
    if (!(await matchesCopy(requestedPath))) {
      throw new Error("The published copy changed.");
    }
    return true;
  };

  const writeResolved = Effect.fn("WorkspaceFileSystem.writeResolved")(function* (
    input: ProjectWriteFileInput,
    realTargetPath: string,
    canReplace: FileWriteGuard | undefined,
  ) {
    const writeError = (cause: unknown) =>
      new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: realTargetPath,
        operationPath: isSaveRecoveryError(cause) ? cause.recoveryPath : realTargetPath,
        operation: isFileExchangeUnsupported(cause) ? "exchange-file" : "write-file",
        cause,
      });
    const requestedPath = path.resolve(input.cwd, input.relativePath);
    const conditional =
      input.exchange !== undefined ||
      input.repair !== undefined ||
      input.expectedContentSha256 !== undefined;
    if (input.exchange?.whenIdle && !canReplace) {
      return yield* new WorkspaceFileBusyError({ resolvedPath: realTargetPath });
    }
    const checkedWrite = Effect.fnUntraced(function* (
      write: (
        checkCheckout?: () => Promise<boolean>,
      ) => Effect.Effect<boolean | undefined, WorkspaceFileSystemOperationError>,
    ) {
      // Run the last activity check after the file and checkout leases. The
      // reservation keeps a new turn from starting until native I/O finishes.
      const commit = (current?: () => Promise<boolean>) =>
        conditional && canReplace
          ? Effect.scoped(
              Effect.gen(function* () {
                if (
                  !(yield* tryReserveCheckout(path, realTargetPath)) ||
                  !(yield* canReplace(realTargetPath))
                ) {
                  return yield* new WorkspaceFileBusyError({ resolvedPath: realTargetPath });
                }
                return yield* write(current);
              }),
            )
          : write(current);
      const expected = input.exchange?.checkout ?? input.create?.checkout;
      if (!expected) return yield* commit();
      const tree = yield* Effect.tryPromise({
        try: () => fileWorktree(realTargetPath),
        catch: writeError,
      });
      const guarded = Effect.gen(function* () {
        const checkout = yield* checkoutForFile(realTargetPath, tree).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (!checkout) return;
        const actual = checkout.value;
        if (
          expected === "plain" || actual === "plain"
            ? expected !== actual
            : expected.repository !== actual.repository || expected.branch !== actual.branch
        )
          return;
        // The checkout can also change during native I/O, including after the swap.
        let changed = false;
        const saved = yield* commit(async () => {
          const current = await checkout.current();
          if (!current) changed = true;
          return current;
        });
        return changed ? undefined : saved;
      });
      return yield* tree ? withGitCheckoutLease(tree.root, guarded) : guarded;
    });
    if (input.create) {
      yield* assertReadable(input, path.dirname(realTargetPath), path.basename(realTargetPath));
      const { contents } = input.create.update ?? input.create;
      const created = yield* checkedWrite((checkCheckout) =>
        Effect.tryPromise({
          try: () => createFile(realTargetPath, requestedPath, contents, checkCheckout),
          catch: writeError,
        }).pipe(Effect.uninterruptible),
      );
      if (!created) {
        return yield* new WorkspaceFileChangedError({
          resolvedPath: realTargetPath,
          checkoutChanged: created === undefined,
        });
      }
      yield* workspaceEntries.refresh(input.cwd);
      return;
    }
    if (conditional) yield* assertReadable(input, realTargetPath);
    if (
      !conditional &&
      !(yield* fileSystem.exists(realTargetPath).pipe(Effect.orElseSucceed(() => false)))
    ) {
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
      yield* Effect.tryPromise({
        // If a file appeared during creation, overwriting it would bypass its lease.
        try: () =>
          NodeFSP.writeFile(realTargetPath, input.contents, {
            flag:
              NodeFS.constants.O_WRONLY |
              NodeFS.constants.O_CREAT |
              NodeFS.constants.O_EXCL |
              (NodeFS.constants.O_NOFOLLOW ?? 0),
          }),
        catch: writeError,
      }).pipe(Effect.uninterruptible);
      yield* workspaceEntries.refresh(input.cwd);
      return;
    }

    // A write-only open of a FIFO waits for a reader before we can check the file type.
    const flags =
      (conditional ? NodeFS.constants.O_RDWR : NodeFS.constants.O_WRONLY) |
      (NodeFS.constants.O_NONBLOCK ?? 0) |
      (NodeFS.constants.O_NOFOLLOW ?? 0);
    const saved = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(realTargetPath, flags).catch(changedPathAsNull),
        catch: writeError,
      }),
      // Keep the lease wait interruptible. Once a write starts, hold the lease
      // until native I/O finishes even if the caller leaves.
      Effect.fnUntraced(function* (handle) {
        if (!handle) return false;
        const stat = yield* Effect.tryPromise({
          try: () => handle.stat({ bigint: true }),
          catch: writeError,
        });
        if (!stat.isFile()) {
          if (conditional) return false;
          return yield* new WorkspacePathNotFileError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
          });
        }
        // Hard links share bytes but have different real paths. Lock the
        // opened file and keep its inode when there are multiple names.
        const write = (checkCheckout?: () => Promise<boolean>) =>
          Effect.tryPromise({
            try: () =>
              writeExisting(
                handle,
                realTargetPath,
                requestedPath,
                input,
                exchangePlatform,
                checkCheckout,
              ),
            catch: writeError,
          }).pipe(Effect.uninterruptible);
        return yield* withWorkspaceLease(`file:${stat.dev}:${stat.ino}`, checkedWrite(write));
      }),
      (handle) =>
        handle ? Effect.tryPromise({ try: () => handle.close(), catch: writeError }) : Effect.void,
    );
    if (!saved) {
      return yield* new WorkspaceFileChangedError({
        resolvedPath: realTargetPath,
        checkoutChanged: saved === undefined,
      });
    }
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input, canReplace) {
    const target = yield* resolveWriteTarget(input, input.create !== undefined);
    // Keep creation and subsequent saves in order, including through symlinks.
    // External editors do not take either lease.
    yield* withWorkspaceLease(
      target.realTargetPath,
      writeResolved(input, target.realTargetPath, canReplace),
    );
    return { relativePath: target.relativePath };
  });

  return WorkspaceFileSystem.of({ getMetadata, readFile, watchFile, writeFile });
});

export const layer = Layer.effect(WorkspaceFileSystem, make).pipe(Layer.provide(VcsProcess.layer));
