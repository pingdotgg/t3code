// @effect-diagnostics nodeBuiltinImport:off - Recovery fidelity needs lstat, O_NOFOLLOW/O_CREAT|O_EXCL file handles, and SHA-256 hashing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { VcsProcessExitError, type VcsError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as VcsProcess from "./VcsProcess.ts";

const IN_MEMORY_FILE_LIMIT_BYTES = 256 * 1024;
const IN_MEMORY_TOTAL_LIMIT_BYTES = 8 * 1024 * 1024;
const IO_CHUNK_BYTES = 64 * 1024;
const O_NOFOLLOW_FLAG = NodeFS.constants.O_NOFOLLOW ?? 0;

export interface VcsCheckpointRecoveryFidelity {
  readonly cleanup: Effect.Effect<void>;
}

export type CapturedWorktreeEntry =
  | { readonly kind: "absent" }
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "symlink"; readonly target: string }
  | {
      readonly kind: "file";
      readonly mode: number;
      readonly size: number;
      readonly sha256: string;
      readonly content?:
        | { readonly storage: "memory"; readonly bytes: Uint8Array }
        | { readonly storage: "file"; readonly path: string };
    };

export interface RecordedSubmoduleEntry {
  readonly realPath: string;
  readonly gitDirRealPath: string;
}

export interface TrackedOrTargetPathInfo {
  readonly hasNonGitlink: boolean;
  readonly hasGitlink: boolean;
}

export interface RepoFidelitySnapshot {
  readonly cwd: string;
  readonly realCwd: string;
  readonly workspaceRoot: string;
  readonly topLevel: string;
  readonly gitDirRealPath: string;
  readonly gitCommonDirRealPath: string;
  readonly rootMode: number;
  readonly headCommit: string | null;
  readonly indexPath: string;
  readonly index:
    | { readonly exists: false }
    | {
        readonly exists: true;
        readonly bytes: Uint8Array;
        readonly sha256: string;
      };
  readonly entries: ReadonlyMap<string, CapturedWorktreeEntry>;
  readonly untrackedPaths: ReadonlyArray<string>;
  readonly ignoredDirs: ReadonlySet<string>;
  readonly ignoredFiles: ReadonlySet<string>;
  readonly preRestoreIgnoredRepoPaths: ReadonlyArray<string>;
  readonly preRestoreIgnoredCwdPaths: ReadonlyArray<string>;
  readonly excludePaths: ReadonlyArray<string>;
  readonly nestedRepoDirs: ReadonlySet<string>;
  readonly submoduleRealPaths: ReadonlySet<string>;
  readonly submodules: ReadonlyArray<RecordedSubmoduleEntry>;
}

interface RecoveryFidelityStore {
  readonly snapshots: Map<string, RepoFidelitySnapshot>;
  readonly tempDirs: Set<string>;
  spillDir: string | undefined;
  spillCounter: number;
  inMemoryBytes: number;
}

const fidelityStores = new WeakMap<VcsCheckpointRecoveryFidelity, RecoveryFidelityStore>();

export function createCheckpointRecoveryFidelity(): VcsCheckpointRecoveryFidelity {
  const store: RecoveryFidelityStore = {
    snapshots: new Map(),
    tempDirs: new Set(),
    spillDir: undefined,
    spillCounter: 0,
    inMemoryBytes: 0,
  };
  const handle: VcsCheckpointRecoveryFidelity = {
    cleanup: Effect.promise(async () => {
      const dirs = Array.from(store.tempDirs);
      store.tempDirs.clear();
      store.spillDir = undefined;
      store.snapshots.clear();
      store.inMemoryBytes = 0;
      await Promise.all(
        dirs.map((dir) => NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
      );
    }),
  };
  fidelityStores.set(handle, store);
  return handle;
}

const getStore = (
  handle: VcsCheckpointRecoveryFidelity | undefined,
): RecoveryFidelityStore | undefined =>
  handle === undefined ? undefined : fidelityStores.get(handle);

export function getRepoFidelitySnapshot(
  handle: VcsCheckpointRecoveryFidelity | undefined,
  realCwd: string,
): RepoFidelitySnapshot | undefined {
  return getStore(handle)?.snapshots.get(realCwd);
}

const isErrno = (error: unknown, ...codes: ReadonlyArray<string>): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  codes.includes(error.code);

export type InspectedFilesystemEntry =
  | { readonly kind: "absent" }
  | { readonly kind: "symlink" }
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "file"; readonly size: number; readonly mode: number }
  | { readonly kind: "other" };

export const inspectPathNoFollow = (
  targetPath: string,
  error: { readonly operation: string; readonly cwd: string; readonly detail: string },
): Effect.Effect<InspectedFilesystemEntry, VcsError> =>
  Effect.tryPromise({
    try: async (): Promise<InspectedFilesystemEntry> => {
      try {
        const stat = await NodeFSP.lstat(targetPath);
        if (stat.isSymbolicLink()) return { kind: "symlink" };
        if (stat.isDirectory()) return { kind: "directory", mode: stat.mode & 0o7777 };
        if (stat.isFile()) return { kind: "file", size: stat.size, mode: stat.mode & 0o7777 };
        return { kind: "other" };
      } catch (err) {
        if (isErrno(err, "ENOENT", "ENOTDIR")) {
          return { kind: "absent" };
        }
        throw err;
      }
    },
    catch: () => toFidelityError(error.operation, "git submodule", error.cwd, error.detail),
  });

export const readRegularFileBytesNoFollow = (
  targetPath: string,
  error: { readonly operation: string; readonly cwd: string; readonly detail: string },
  maxBytes?: number,
): Effect.Effect<Uint8Array, VcsError> =>
  Effect.tryPromise({
    try: async () => {
      const fh = await openRegularFileNoFollow(targetPath);
      try {
        const stat = await fh.stat();
        if (maxBytes !== undefined && stat.size > maxBytes) {
          throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes).`);
        }
        return await fh.readFile();
      } finally {
        await fh.close().catch(() => undefined);
      }
    },
    catch: () => toFidelityError(error.operation, "git submodule", error.cwd, error.detail),
  });

const isStrictDescendantPath = (parent: string, child: string): boolean => {
  const resolvedParent = NodePath.resolve(parent);
  const resolvedChild = NodePath.resolve(child);
  const relative = NodePath.relative(resolvedParent, resolvedChild);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
};

const isEqualOrStrictDescendantPath = (parent: string, candidate: string): boolean =>
  NodePath.resolve(parent) === NodePath.resolve(candidate) ||
  isStrictDescendantPath(parent, candidate);

const validateRelativeWorkspacePath = (relPath: string): ReadonlyArray<string> => {
  if (relPath.length === 0 || relPath.includes("\0")) {
    throw new Error("Workspace path is empty or contains a NUL byte.");
  }
  if (
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    /^[A-Za-z]:/.test(relPath) ||
    NodePath.isAbsolute(relPath)
  ) {
    throw new Error(`Workspace path must be relative: ${relPath}`);
  }
  if (relPath.split(/[/\\]/).some((segment) => segment === "..")) {
    throw new Error(`Workspace path must not traverse parent directories: ${relPath}`);
  }
  const segments = relPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Workspace path must be canonical: ${relPath}`);
  }
  if (segments[0] === ".git") {
    throw new Error(`Workspace path must not target .git: ${relPath}`);
  }
  return segments;
};

const resolveWorkspaceRootReal = async (workspaceRoot: string): Promise<string> => {
  const rootReal = await NodeFSP.realpath(workspaceRoot);
  const rootStat = await NodeFSP.lstat(rootReal);
  if (!rootStat.isDirectory()) {
    throw new Error("Workspace root is not a directory.");
  }
  return rootReal;
};

type SafeTargetResolution =
  | {
      readonly status: "ready";
      readonly fullPath: string;
      readonly parentDir: string;
      readonly leafName: string;
    }
  | { readonly status: "missing-ancestor" }
  | { readonly status: "non-dir-ancestor" };

// Validate every ancestor segment from workspaceRootReal down to parentDir with lstat so no
// filesystem operation can ever traverse a symlink directory out of the workspace.
const resolveSafeTargetInWorkspace = async (
  workspaceRootReal: string,
  relPath: string,
  options?: {
    readonly allowMissingAncestors?: boolean;
    readonly allowNonDirAncestors?: boolean;
  },
): Promise<SafeTargetResolution> => {
  const segments = validateRelativeWorkspacePath(relPath);
  let current = workspaceRootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    const next = NodePath.join(current, segment);
    let stat: NodeFS.Stats;
    try {
      stat = await NodeFSP.lstat(next);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        const prevReal = await NodeFSP.realpath(current);
        if (!isEqualOrStrictDescendantPath(workspaceRootReal, prevReal)) {
          throw new Error("Workspace ancestor escaped root.", { cause: error });
        }
        if (options?.allowMissingAncestors === true) {
          return { status: "missing-ancestor" };
        }
        throw error;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to traverse symlink ancestor at ${segments.slice(0, i + 1).join("/")}.`,
      );
    }
    if (!stat.isDirectory()) {
      if (options?.allowNonDirAncestors === true) {
        return { status: "non-dir-ancestor" };
      }
      throw new Error(`Expected directory ancestor at ${segments.slice(0, i + 1).join("/")}.`);
    }
    current = next;
  }
  const parentReal = await NodeFSP.realpath(current);
  if (!isEqualOrStrictDescendantPath(workspaceRootReal, parentReal)) {
    throw new Error("Parent directory escaped workspace root.");
  }
  const leafName = segments[segments.length - 1]!;
  const fullPath = NodePath.join(parentReal, leafName);
  if (!isStrictDescendantPath(workspaceRootReal, fullPath)) {
    throw new Error("Target path escaped workspace root.");
  }
  return { status: "ready", fullPath, parentDir: parentReal, leafName };
};

const safeEnsureParentDirs = async (
  workspaceRootReal: string,
  relPath: string,
  platform: NodeJS.Platform,
): Promise<{ readonly fullPath: string; readonly parentDir: string }> => {
  const segments = validateRelativeWorkspacePath(relPath);
  let current = workspaceRootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    const next = NodePath.join(current, segment);
    let stat: NodeFS.Stats | null = null;
    try {
      stat = await NodeFSP.lstat(next);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing to traverse symlink ancestor at ${segments.slice(0, i + 1).join("/")}.`,
        );
      }
      if (!stat.isDirectory()) {
        throw new Error(`Expected directory ancestor at ${segments.slice(0, i + 1).join("/")}.`);
      }
      if (platform !== "win32" && (stat.mode & 0o700) !== 0o700) {
        await NodeFSP.chmod(next, (stat.mode & 0o7777) | 0o700);
      }
    } else {
      const prevReal = await NodeFSP.realpath(current);
      if (!isEqualOrStrictDescendantPath(workspaceRootReal, prevReal)) {
        throw new Error("Workspace ancestor escaped root.");
      }
      await NodeFSP.mkdir(next, 0o700);
    }
    current = next;
  }
  const parentReal = await NodeFSP.realpath(current);
  if (!isEqualOrStrictDescendantPath(workspaceRootReal, parentReal)) {
    throw new Error("Parent directory escaped workspace root.");
  }
  const fullPath = NodePath.join(parentReal, segments[segments.length - 1]!);
  if (!isStrictDescendantPath(workspaceRootReal, fullPath)) {
    throw new Error("Target path escaped workspace root.");
  }
  return { fullPath, parentDir: parentReal };
};

const safeRemoveEntry = async (
  workspaceRootReal: string,
  relPath: string,
  platform: NodeJS.Platform,
): Promise<void> => {
  const resolved = await resolveSafeTargetInWorkspace(workspaceRootReal, relPath, {
    allowMissingAncestors: true,
    allowNonDirAncestors: true,
  });
  if (resolved.status !== "ready") return;
  let stat: NodeFS.Stats;
  try {
    stat = await NodeFSP.lstat(resolved.fullPath);
  } catch (error) {
    if (isErrno(error, "ENOENT", "ENOTDIR")) return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    await NodeFSP.unlink(resolved.fullPath);
    return;
  }
  const realDir = await NodeFSP.realpath(resolved.fullPath);
  if (!isStrictDescendantPath(workspaceRootReal, realDir)) {
    throw new Error(`Refusing to delete directory outside workspace root: ${relPath}`);
  }
  if (platform !== "win32" && (stat.mode & 0o700) !== 0o700) {
    await NodeFSP.chmod(resolved.fullPath, (stat.mode & 0o7777) | 0o700);
  }
  const children = await NodeFSP.readdir(resolved.fullPath);
  for (const child of children) {
    if (
      child === "" ||
      child === "." ||
      child === ".." ||
      child.includes("/") ||
      child.includes("\0")
    ) {
      throw new Error(`Unsafe directory entry name under ${relPath}.`);
    }
    await safeRemoveEntry(workspaceRootReal, `${relPath}/${child}`, platform);
  }
  await NodeFSP.rmdir(resolved.fullPath);
};

const openRegularFileNoFollow = async (filePath: string): Promise<NodeFSP.FileHandle> => {
  const fh = await NodeFSP.open(filePath, NodeFS.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new Error(`Expected regular file at ${filePath}.`);
    }
    return fh;
  } catch (error) {
    await fh.close().catch(() => undefined);
    throw error;
  }
};

const hashBytes = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const hashFileNoFollow = async (
  filePath: string,
): Promise<{ readonly size: number; readonly sha256: string }> => {
  const fh = await openRegularFileNoFollow(filePath);
  try {
    const hash = NodeCrypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(IO_CHUNK_BYTES);
    let size = 0;
    while (true) {
      const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { size, sha256: hash.digest("hex") };
  } finally {
    await fh.close().catch(() => undefined);
  }
};

const readAndHashFileNoFollow = async (
  filePath: string,
): Promise<{ readonly bytes: Uint8Array; readonly size: number; readonly sha256: string }> => {
  const fh = await openRegularFileNoFollow(filePath);
  try {
    const bytes = await fh.readFile();
    return { bytes, size: bytes.byteLength, sha256: hashBytes(bytes) };
  } finally {
    await fh.close().catch(() => undefined);
  }
};

const copyAndHashFileNoFollow = async (
  sourcePath: string,
  destPath: string,
): Promise<{ readonly size: number; readonly sha256: string }> => {
  const src = await openRegularFileNoFollow(sourcePath);
  let dst: NodeFSP.FileHandle | undefined;
  try {
    dst = await NodeFSP.open(
      destPath,
      NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        O_NOFOLLOW_FLAG,
      0o600,
    );
    const hash = NodeCrypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(IO_CHUNK_BYTES);
    let size = 0;
    while (true) {
      const { bytesRead } = await src.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const slice = buffer.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const result = await dst.write(slice, written, bytesRead - written, null);
        written += result.bytesWritten;
      }
      size += bytesRead;
    }
    return { size, sha256: hash.digest("hex") };
  } finally {
    await src.close().catch(() => undefined);
    await dst?.close().catch(() => undefined);
  }
};

const writeFileNoFollow = async (
  destPath: string,
  bytes: Uint8Array,
  mode: number,
  platform: NodeJS.Platform,
): Promise<void> => {
  const dst = await NodeFSP.open(
    destPath,
    NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      O_NOFOLLOW_FLAG,
    0o600,
  );
  try {
    await dst.writeFile(bytes);
    if (platform !== "win32") {
      await dst.chmod(mode);
    }
  } finally {
    await dst.close().catch(() => undefined);
  }
};

const copyFileToTargetNoFollow = async (
  sourcePath: string,
  destPath: string,
  mode: number,
  platform: NodeJS.Platform,
): Promise<void> => {
  const src = await openRegularFileNoFollow(sourcePath);
  let dst: NodeFSP.FileHandle | undefined;
  try {
    dst = await NodeFSP.open(
      destPath,
      NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        O_NOFOLLOW_FLAG,
      0o600,
    );
    const buffer = Buffer.allocUnsafe(IO_CHUNK_BYTES);
    while (true) {
      const { bytesRead } = await src.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const slice = buffer.subarray(0, bytesRead);
      let written = 0;
      while (written < bytesRead) {
        const result = await dst.write(slice, written, bytesRead - written, null);
        written += result.bytesWritten;
      }
    }
    if (platform !== "win32") {
      await dst.chmod(mode);
    }
  } finally {
    await src.close().catch(() => undefined);
    await dst?.close().catch(() => undefined);
  }
};

const ensureSpillDir = async (store: RecoveryFidelityStore): Promise<string> => {
  if (store.spillDir !== undefined) return store.spillDir;
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-recovery-fidelity-"));
  store.spillDir = dir;
  store.tempDirs.add(dir);
  return dir;
};

const isExcludedPath = (relPath: string, excludePaths: ReadonlyArray<string>): boolean => {
  if (excludePaths.length === 0) return false;
  return excludePaths.some(
    (excluded) => relPath === excluded || relPath.startsWith(`${excluded}/`),
  );
};

const buildProtectedAncestors = (
  snapshot: Pick<
    RepoFidelitySnapshot,
    "excludePaths" | "ignoredDirs" | "ignoredFiles" | "nestedRepoDirs"
  >,
): ReadonlySet<string> => {
  const ancestors = new Set<string>();
  const addAncestors = (relPath: string, includeSelf: boolean) => {
    if (includeSelf) {
      ancestors.add(relPath);
    }
    let slash = relPath.indexOf("/");
    while (slash !== -1) {
      ancestors.add(relPath.slice(0, slash));
      slash = relPath.indexOf("/", slash + 1);
    }
  };
  for (const excluded of snapshot.excludePaths) {
    addAncestors(excluded, true);
  }
  for (const ignoredDir of snapshot.ignoredDirs) {
    addAncestors(ignoredDir, true);
  }
  for (const ignoredFile of snapshot.ignoredFiles) {
    addAncestors(ignoredFile, false);
  }
  for (const nestedDir of snapshot.nestedRepoDirs) {
    addAncestors(nestedDir, true);
  }
  return ancestors;
};

const hasDotGitEntry = async (dirPath: string): Promise<boolean> => {
  try {
    await NodeFSP.lstat(NodePath.join(dirPath, ".git"));
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT", "ENOTDIR")) return false;
    throw error;
  }
};

type RelativePathProbe =
  | { readonly kind: "absent" }
  | { readonly kind: "symlink-ancestor" }
  | { readonly kind: "non-dir-ancestor" }
  | { readonly kind: "symlink" }
  | { readonly kind: "directory"; readonly fullPath: string }
  | { readonly kind: "other" };

export const assertNoNestedRepoBoundaryOverlap = Effect.fn(
  "GitVcsDriver.assertNoNestedRepoBoundaryOverlap",
)(function* (input: {
  readonly operation: string;
  readonly cwd: string;
  readonly paths: ReadonlyMap<string, TrackedOrTargetPathInfo>;
  readonly populatedSubmoduleRelPaths: ReadonlySet<string>;
  readonly excludePaths: ReadonlyArray<string>;
}): Effect.fn.Return<void, VcsError> {
  if (input.paths.size === 0) {
    return;
  }
  yield* Effect.tryPromise({
    try: async () => {
      const workspaceRootReal = await resolveWorkspaceRootReal(input.cwd);
      const probeCache = new Map<string, RelativePathProbe>();
      const dotGitCache = new Map<string, boolean>();
      const scannedDirs = new Set<string>();

      const probeRelativeNoFollow = async (relPath: string): Promise<RelativePathProbe> => {
        const cached = probeCache.get(relPath);
        if (cached !== undefined) return cached;
        const segments = validateRelativeWorkspacePath(relPath);
        let current = workspaceRootReal;
        let prefix = "";
        for (let i = 0; i < segments.length; i += 1) {
          const segment = segments[i]!;
          prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
          const segCached = probeCache.get(prefix);
          if (segCached !== undefined) {
            if (i < segments.length - 1) {
              if (segCached.kind === "directory") {
                current = segCached.fullPath;
                continue;
              }
              const result: RelativePathProbe =
                segCached.kind === "absent"
                  ? { kind: "absent" }
                  : segCached.kind === "symlink" || segCached.kind === "symlink-ancestor"
                    ? { kind: "symlink-ancestor" }
                    : { kind: "non-dir-ancestor" };
              probeCache.set(relPath, result);
              return result;
            }
            return segCached;
          }
          const next = NodePath.join(current, segment);
          let stat: NodeFS.Stats;
          try {
            stat = await NodeFSP.lstat(next);
          } catch (error) {
            if (isErrno(error, "ENOENT", "ENOTDIR")) {
              const absent: RelativePathProbe = { kind: "absent" };
              probeCache.set(prefix, absent);
              probeCache.set(relPath, absent);
              return absent;
            }
            throw error;
          }
          if (stat.isSymbolicLink()) {
            probeCache.set(prefix, { kind: "symlink" });
            if (i < segments.length - 1) {
              const symAnc: RelativePathProbe = { kind: "symlink-ancestor" };
              probeCache.set(relPath, symAnc);
              return symAnc;
            }
            return { kind: "symlink" };
          }
          if (stat.isDirectory()) {
            const dirProbe: RelativePathProbe = { kind: "directory", fullPath: next };
            probeCache.set(prefix, dirProbe);
            current = next;
            if (i === segments.length - 1) {
              return dirProbe;
            }
            continue;
          }
          probeCache.set(prefix, { kind: "other" });
          if (i < segments.length - 1) {
            const nonDir: RelativePathProbe = { kind: "non-dir-ancestor" };
            probeCache.set(relPath, nonDir);
            return nonDir;
          }
          return { kind: "other" };
        }
        return { kind: "absent" };
      };

      const cachedHasDotGit = async (dirPath: string): Promise<boolean> => {
        const cached = dotGitCache.get(dirPath);
        if (cached !== undefined) return cached;
        const result = await hasDotGitEntry(dirPath);
        dotGitCache.set(dirPath, result);
        return result;
      };

      const containsDescendantDotGit = async (
        dirRelPath: string,
        dirFullPath: string,
      ): Promise<boolean> => {
        if (scannedDirs.has(dirRelPath)) return false;
        scannedDirs.add(dirRelPath);
        const dirReal = await NodeFSP.realpath(dirFullPath);
        if (!isStrictDescendantPath(workspaceRootReal, dirReal)) {
          throw new Error(`Directory escaped workspace root: ${dirRelPath}`);
        }
        const names = await NodeFSP.readdir(dirReal);
        for (const name of names) {
          if (
            name === "" ||
            name === "." ||
            name === ".." ||
            name.includes("/") ||
            name.includes("\0")
          ) {
            throw new Error(`Unsafe workspace entry name: ${name}`);
          }
          const childRelPath = `${dirRelPath}/${name}`;
          if (isExcludedPath(childRelPath, input.excludePaths)) continue;
          const childFullPath = NodePath.join(dirReal, name);
          const stat = await NodeFSP.lstat(childFullPath);
          if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
          if (await cachedHasDotGit(childFullPath)) {
            return true;
          }
          if (await containsDescendantDotGit(childRelPath, childFullPath)) {
            return true;
          }
        }
        return false;
      };

      const strictAncestorDirs = new Set<string>();
      for (const relPath of input.paths.keys()) {
        let slash = relPath.indexOf("/");
        while (slash !== -1) {
          strictAncestorDirs.add(relPath.slice(0, slash));
          slash = relPath.indexOf("/", slash + 1);
        }
      }

      // 1. Any tracked/target/HEAD/index path strictly inside a directory containing `.git`
      //    would let outer Git overwrite or delete files inside that nested repository.
      for (const dirRel of strictAncestorDirs) {
        const probe = await probeRelativeNoFollow(dirRel);
        if (probe.kind === "directory" && (await cachedHasDotGit(probe.fullPath))) {
          throw new Error(`Path overlaps nested repository at ${dirRel}.`);
        }
      }

      // 2. Any tracked/target/HEAD/index path landing directly on or above a nested repository
      //    (unless it is strictly a gitlink for a validated populated submodule) must fail closed.
      for (const [relPath, info] of input.paths) {
        const probe = await probeRelativeNoFollow(relPath);
        if (probe.kind !== "directory") continue;
        if (await cachedHasDotGit(probe.fullPath)) {
          const isAllowedSubmoduleGitlink =
            input.populatedSubmoduleRelPaths.has(relPath) && !info.hasNonGitlink;
          if (!isAllowedSubmoduleGitlink) {
            throw new Error(`Path collides with nested repository at ${relPath}.`);
          }
          continue;
        }
        if (info.hasNonGitlink || !input.populatedSubmoduleRelPaths.has(relPath)) {
          if (await containsDescendantDotGit(relPath, probe.fullPath)) {
            throw new Error(`Path overlaps descendant nested repository under ${relPath}.`);
          }
        }
      }
    },
    catch: () =>
      toFidelityError(
        input.operation,
        "git restore",
        input.cwd,
        "Cannot restore checkpoint because a tracked or target path overlaps a nested Git repository.",
      ),
  });
});

const pathDepth = (relPath: string): number => {
  let depth = 1;
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath.charCodeAt(i) === 47) depth += 1;
  }
  return depth;
};

const setsEqual = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
};

const toFidelityError = (
  operation: string,
  command: string,
  cwd: string,
  detail: string,
): VcsError =>
  new VcsProcessExitError({
    operation,
    command,
    cwd,
    exitCode: 1,
    detail,
    failureKind: "command-failed",
  });

export const captureRepoFidelity = Effect.fn("GitVcsDriver.captureRepoFidelity")(function* (input: {
  readonly handle: VcsCheckpointRecoveryFidelity;
  readonly operation: string;
  readonly cwd: string;
  readonly realCwd: string;
  readonly topLevel: string;
  readonly gitDirRealPath: string;
  readonly gitCommonDirRealPath: string;
  readonly headCommit: string | null;
  readonly indexPath: string;
  readonly preserveContentPaths: ReadonlySet<string>;
  readonly preserveAllContent: boolean;
  readonly untrackedPaths: ReadonlyArray<string>;
  readonly ignoredDirs: ReadonlySet<string>;
  readonly ignoredFiles: ReadonlySet<string>;
  readonly preRestoreIgnoredRepoPaths: ReadonlyArray<string>;
  readonly preRestoreIgnoredCwdPaths: ReadonlyArray<string>;
  readonly excludePaths: ReadonlyArray<string>;
  readonly submoduleRelPaths: ReadonlySet<string>;
  readonly submoduleRealPaths: ReadonlySet<string>;
  readonly submodules: ReadonlyArray<RecordedSubmoduleEntry>;
  readonly nestedRepoForbiddenPaths?: ReadonlyMap<string, TrackedOrTargetPathInfo>;
}): Effect.fn.Return<void, VcsError> {
  const store = getStore(input.handle);
  if (store === undefined) {
    return yield* toFidelityError(
      input.operation,
      "capture-fidelity",
      input.cwd,
      "Recovery fidelity handle is unavailable.",
    );
  }

  const snapshot = yield* Effect.tryPromise({
    try: async (): Promise<RepoFidelitySnapshot> => {
      const workspaceRootReal = await resolveWorkspaceRootReal(input.realCwd);
      const rootStat = await NodeFSP.lstat(workspaceRootReal);
      const rootMode = rootStat.mode & 0o7777;

      let index: RepoFidelitySnapshot["index"];
      try {
        const indexStat = await NodeFSP.lstat(input.indexPath);
        if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
          throw new Error("Git index path is not a regular file.");
        }
        const { bytes, sha256 } = await readAndHashFileNoFollow(input.indexPath);
        index = { exists: true, bytes, sha256 };
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          index = { exists: false };
        } else {
          throw error;
        }
      }

      const entries = new Map<string, CapturedWorktreeEntry>();
      const nestedRepoDirs = new Set<string>(input.submoduleRelPaths);
      const forbiddenNestedAncestors = new Set<string>();
      const forbiddenNestedExact = new Set<string>();
      const addForbiddenPath = (relPath: string, allowSubmoduleGitlink: boolean) => {
        let slash = relPath.indexOf("/");
        while (slash !== -1) {
          forbiddenNestedAncestors.add(relPath.slice(0, slash));
          slash = relPath.indexOf("/", slash + 1);
        }
        if (!allowSubmoduleGitlink) {
          forbiddenNestedExact.add(relPath);
        }
      };
      for (const relPath of input.preserveContentPaths) {
        addForbiddenPath(relPath, input.submoduleRelPaths.has(relPath));
      }
      if (input.nestedRepoForbiddenPaths !== undefined) {
        for (const [relPath, info] of input.nestedRepoForbiddenPaths) {
          addForbiddenPath(relPath, input.submoduleRelPaths.has(relPath) && !info.hasNonGitlink);
        }
      }

      const walkDir = async (dirRelPath: string | null, dirRealPath: string): Promise<void> => {
        const names = (await NodeFSP.readdir(dirRealPath)).toSorted();
        for (const name of names) {
          if (dirRelPath === null && name === ".git") continue;
          if (
            name === "" ||
            name === "." ||
            name === ".." ||
            name.includes("/") ||
            name.includes("\0")
          ) {
            throw new Error(`Unsafe workspace entry name: ${name}`);
          }
          const childRelPath = dirRelPath === null ? name : `${dirRelPath}/${name}`;
          if (isExcludedPath(childRelPath, input.excludePaths)) continue;
          if (input.ignoredDirs.has(childRelPath)) {
            if (
              forbiddenNestedAncestors.has(childRelPath) ||
              forbiddenNestedExact.has(childRelPath)
            ) {
              throw new Error(
                `Ignored nested repository overlaps restorable path: ${childRelPath}`,
              );
            }
            continue;
          }
          if (input.ignoredFiles.has(childRelPath)) continue;
          if (nestedRepoDirs.has(childRelPath)) {
            if (
              forbiddenNestedAncestors.has(childRelPath) ||
              forbiddenNestedExact.has(childRelPath)
            ) {
              throw new Error(`Nested repository overlaps restorable path: ${childRelPath}`);
            }
            continue;
          }

          const childFullPath = NodePath.join(dirRealPath, name);
          const stat = await NodeFSP.lstat(childFullPath);

          if (stat.isSymbolicLink()) {
            const target = await NodeFSP.readlink(childFullPath);
            entries.set(childRelPath, { kind: "symlink", target });
            continue;
          }

          if (stat.isDirectory()) {
            if (await hasDotGitEntry(childFullPath)) {
              if (
                forbiddenNestedAncestors.has(childRelPath) ||
                forbiddenNestedExact.has(childRelPath)
              ) {
                throw new Error(`Nested repository overlaps restorable path: ${childRelPath}`);
              }
              nestedRepoDirs.add(childRelPath);
              continue;
            }
            const childRealPath = await NodeFSP.realpath(childFullPath);
            if (!isStrictDescendantPath(workspaceRootReal, childRealPath)) {
              throw new Error(`Directory escaped workspace root: ${childRelPath}`);
            }
            entries.set(childRelPath, { kind: "directory", mode: stat.mode & 0o7777 });
            await walkDir(childRelPath, childRealPath);
            continue;
          }

          if (stat.isFile()) {
            const mode = stat.mode & 0o7777;
            const saveContent =
              input.preserveAllContent || input.preserveContentPaths.has(childRelPath);
            if (saveContent) {
              if (
                stat.size <= IN_MEMORY_FILE_LIMIT_BYTES &&
                store.inMemoryBytes + stat.size <= IN_MEMORY_TOTAL_LIMIT_BYTES
              ) {
                const { bytes, size, sha256 } = await readAndHashFileNoFollow(childFullPath);
                store.inMemoryBytes += bytes.byteLength;
                entries.set(childRelPath, {
                  kind: "file",
                  mode,
                  size,
                  sha256,
                  content: { storage: "memory", bytes },
                });
              } else {
                const spillDir = await ensureSpillDir(store);
                store.spillCounter += 1;
                const spillPath = NodePath.join(spillDir, `blob-${store.spillCounter}`);
                const { size, sha256 } = await copyAndHashFileNoFollow(childFullPath, spillPath);
                entries.set(childRelPath, {
                  kind: "file",
                  mode,
                  size,
                  sha256,
                  content: { storage: "file", path: spillPath },
                });
              }
            } else {
              const { size, sha256 } = await hashFileNoFollow(childFullPath);
              entries.set(childRelPath, {
                kind: "file",
                mode,
                size,
                sha256,
              });
            }
            continue;
          }

          throw new Error(`Unsupported filesystem entry type at ${childRelPath}.`);
        }
      };

      await walkDir(null, workspaceRootReal);

      return {
        cwd: input.cwd,
        realCwd: input.realCwd,
        workspaceRoot: workspaceRootReal,
        topLevel: input.topLevel,
        gitDirRealPath: input.gitDirRealPath,
        gitCommonDirRealPath: input.gitCommonDirRealPath,
        rootMode,
        headCommit: input.headCommit,
        indexPath: input.indexPath,
        index,
        entries,
        untrackedPaths: input.untrackedPaths.slice(),
        ignoredDirs: new Set(input.ignoredDirs),
        ignoredFiles: new Set(input.ignoredFiles),
        preRestoreIgnoredRepoPaths: input.preRestoreIgnoredRepoPaths.slice(),
        preRestoreIgnoredCwdPaths: input.preRestoreIgnoredCwdPaths.slice(),
        excludePaths: input.excludePaths.slice(),
        nestedRepoDirs,
        submoduleRealPaths: new Set(input.submoduleRealPaths),
        submodules: input.submodules.slice(),
      };
    },
    catch: () =>
      toFidelityError(
        input.operation,
        "capture-fidelity",
        input.cwd,
        "Could not capture recovery fidelity snapshot.",
      ),
  });

  store.snapshots.set(input.realCwd, snapshot);
});

export const restoreRepoFidelityWorktree = Effect.fn("GitVcsDriver.restoreRepoFidelityWorktree")(
  function* (input: {
    readonly operation: string;
    readonly snapshot: RepoFidelitySnapshot;
    readonly platform: NodeJS.Platform;
  }): Effect.fn.Return<void, VcsError> {
    yield* Effect.tryPromise({
      try: async () => {
        const workspaceRootReal = await resolveWorkspaceRootReal(input.snapshot.workspaceRoot);
        if (input.platform !== "win32") {
          const rootStat = await NodeFSP.lstat(workspaceRootReal);
          if ((rootStat.mode & 0o700) !== 0o700) {
            await NodeFSP.chmod(workspaceRootReal, (rootStat.mode & 0o7777) | 0o700);
          }
        }

        const absentEntries: Array<string> = [];
        const dirEntries: Array<readonly [string, number]> = [];
        const leafEntries: Array<
          readonly [string, Extract<CapturedWorktreeEntry, { readonly kind: "file" | "symlink" }>]
        > = [];

        for (const [relPath, entry] of input.snapshot.entries) {
          validateRelativeWorkspacePath(relPath);
          if (entry.kind === "absent") {
            absentEntries.push(relPath);
          } else if (entry.kind === "directory") {
            dirEntries.push([relPath, entry.mode]);
          } else {
            leafEntries.push([relPath, entry]);
          }
        }

        // 1. Remove explicit absent entries first, strictly refusing ancestor symlinks.
        absentEntries.sort((a, b) => pathDepth(b) - pathDepth(a) || b.length - a.length);
        for (const relPath of absentEntries) {
          await safeRemoveEntry(workspaceRootReal, relPath, input.platform);
        }

        // 2. Walk current workspace without following symlinks to remove strays and unblock restrictive dirs.
        const strayOrMismatched: Array<string> = [];
        const protectedAncestors = buildProtectedAncestors(input.snapshot);
        const shouldSkip = (relPath: string): boolean =>
          isExcludedPath(relPath, input.snapshot.excludePaths) ||
          input.snapshot.ignoredDirs.has(relPath) ||
          input.snapshot.ignoredFiles.has(relPath) ||
          input.snapshot.nestedRepoDirs.has(relPath);

        const scanForCleanup = async (
          dirRelPath: string | null,
          dirRealPath: string,
        ): Promise<void> => {
          if (input.platform !== "win32" && dirRelPath !== null) {
            const dirStat = await NodeFSP.lstat(dirRealPath);
            if (dirStat.isDirectory() && (dirStat.mode & 0o700) !== 0o700) {
              await NodeFSP.chmod(dirRealPath, (dirStat.mode & 0o7777) | 0o700);
            }
          }
          const names = await NodeFSP.readdir(dirRealPath);
          for (const name of names) {
            if (dirRelPath === null && name === ".git") continue;
            if (
              name === "" ||
              name === "." ||
              name === ".." ||
              name.includes("/") ||
              name.includes("\0")
            ) {
              throw new Error(`Unsafe workspace entry name: ${name}`);
            }
            const childRelPath = dirRelPath === null ? name : `${dirRelPath}/${name}`;
            if (shouldSkip(childRelPath)) continue;
            const childFullPath = NodePath.join(dirRealPath, name);
            const stat = await NodeFSP.lstat(childFullPath);
            const expected = input.snapshot.entries.get(childRelPath);

            if (stat.isDirectory()) {
              if (expected === undefined || expected.kind !== "directory") {
                if (protectedAncestors.has(childRelPath)) {
                  const childRealPath = await NodeFSP.realpath(childFullPath);
                  if (!isStrictDescendantPath(workspaceRootReal, childRealPath)) {
                    throw new Error(`Directory escaped workspace root: ${childRelPath}`);
                  }
                  await scanForCleanup(childRelPath, childRealPath);
                } else {
                  strayOrMismatched.push(childRelPath);
                }
              } else {
                const childRealPath = await NodeFSP.realpath(childFullPath);
                if (!isStrictDescendantPath(workspaceRootReal, childRealPath)) {
                  throw new Error(`Directory escaped workspace root: ${childRelPath}`);
                }
                await scanForCleanup(childRelPath, childRealPath);
              }
              continue;
            }

            if (
              expected === undefined ||
              expected.kind === "absent" ||
              expected.kind === "directory"
            ) {
              strayOrMismatched.push(childRelPath);
            }
          }
        };

        await scanForCleanup(null, workspaceRootReal);
        strayOrMismatched.sort((a, b) => pathDepth(b) - pathDepth(a) || b.length - a.length);
        for (const relPath of strayOrMismatched) {
          await safeRemoveEntry(workspaceRootReal, relPath, input.platform);
        }

        // 3. Ensure all captured directories (including empty dirs) exist, shallowest first, writable for children.
        dirEntries.sort((a, b) => pathDepth(a[0]) - pathDepth(b[0]) || a[0].length - b[0].length);
        for (const [relPath] of dirEntries) {
          const { fullPath } = await safeEnsureParentDirs(
            workspaceRootReal,
            relPath,
            input.platform,
          );
          let stat: NodeFS.Stats | null = null;
          try {
            stat = await NodeFSP.lstat(fullPath);
          } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error;
          }
          if (stat !== null && !stat.isDirectory()) {
            await safeRemoveEntry(workspaceRootReal, relPath, input.platform);
            stat = null;
          }
          if (stat === null) {
            await NodeFSP.mkdir(fullPath, 0o700);
          } else if (input.platform !== "win32" && (stat.mode & 0o700) !== 0o700) {
            await NodeFSP.chmod(fullPath, (stat.mode & 0o7777) | 0o700);
          }
        }

        // 4. Restore files and symlinks with exact raw bytes and POSIX modes without following symlinks.
        for (const [relPath, entry] of leafEntries) {
          const { fullPath } = await safeEnsureParentDirs(
            workspaceRootReal,
            relPath,
            input.platform,
          );
          let existing: NodeFS.Stats | null = null;
          try {
            existing = await NodeFSP.lstat(fullPath);
          } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error;
          }

          if (entry.kind === "symlink") {
            if (existing !== null) {
              if (existing.isSymbolicLink()) {
                const currentTarget = await NodeFSP.readlink(fullPath);
                if (currentTarget === entry.target) continue;
              }
              await safeRemoveEntry(workspaceRootReal, relPath, input.platform);
            }
            await NodeFSP.symlink(entry.target, fullPath);
            continue;
          }

          if (entry.content !== undefined) {
            if (existing !== null) {
              await safeRemoveEntry(workspaceRootReal, relPath, input.platform);
            }
            if (entry.content.storage === "memory") {
              await writeFileNoFollow(fullPath, entry.content.bytes, entry.mode, input.platform);
            } else {
              await copyFileToTargetNoFollow(
                entry.content.path,
                fullPath,
                entry.mode,
                input.platform,
              );
            }
            continue;
          }

          // Clean tracked file restored by Git: verify it is a regular file and restore exact POSIX mode.
          if (existing === null || !existing.isFile()) {
            throw new Error(`Expected regular file at ${relPath}.`);
          }
          if (input.platform !== "win32" && (existing.mode & 0o7777) !== entry.mode) {
            const fh = await openRegularFileNoFollow(fullPath);
            try {
              await fh.chmod(entry.mode);
            } finally {
              await fh.close().catch(() => undefined);
            }
          }
        }

        // 5. Reapply exact directory POSIX modes bottom-up AFTER file restoration so restrictive
        //    parent dirs (e.g. 0700/0500) never block child restores yet end with exact permissions.
        if (input.platform !== "win32") {
          dirEntries.sort((a, b) => pathDepth(b[0]) - pathDepth(a[0]) || b[0].length - a[0].length);
          for (const [relPath, mode] of dirEntries) {
            const resolved = await resolveSafeTargetInWorkspace(workspaceRootReal, relPath);
            if (resolved.status !== "ready") {
              throw new Error(`Directory missing during permission restore: ${relPath}`);
            }
            const stat = await NodeFSP.lstat(resolved.fullPath);
            if (!stat.isDirectory()) {
              throw new Error(`Expected directory during permission restore: ${relPath}`);
            }
            if ((stat.mode & 0o7777) !== mode) {
              await NodeFSP.chmod(resolved.fullPath, mode);
            }
          }
          const rootStat = await NodeFSP.lstat(workspaceRootReal);
          if ((rootStat.mode & 0o7777) !== input.snapshot.rootMode) {
            await NodeFSP.chmod(workspaceRootReal, input.snapshot.rootMode);
          }
        }
      },
      catch: () =>
        toFidelityError(
          input.operation,
          "restore-fidelity-worktree",
          input.snapshot.cwd,
          "Could not restore worktree fidelity.",
        ),
    });
  },
);

export const restoreRepoFidelityIndex = Effect.fn("GitVcsDriver.restoreRepoFidelityIndex")(
  function* (input: {
    readonly operation: string;
    readonly snapshot: RepoFidelitySnapshot;
  }): Effect.fn.Return<void, VcsError> {
    yield* Effect.tryPromise({
      try: async () => {
        const { indexPath, index } = input.snapshot;
        try {
          const existingIndex = await NodeFSP.lstat(indexPath);
          if (existingIndex.isSymbolicLink() || !existingIndex.isFile()) {
            throw new Error("Git index path is not a regular file.");
          }
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error;
        }
        const lockPath = `${indexPath}.lock`;
        await NodeFSP.mkdir(NodePath.dirname(indexPath), { recursive: true });
        // Acquire Git's own index.lock protocol (O_CREAT|O_EXCL|O_NOFOLLOW) so concurrent Git writers are never corrupted.
        const handle = await NodeFSP.open(
          lockPath,
          NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_EXCL |
            O_NOFOLLOW_FLAG,
          0o666,
        );
        let locked = true;
        try {
          if (index.exists) {
            await handle.writeFile(index.bytes);
            await handle.sync();
            await handle.close();
            await NodeFSP.rename(lockPath, indexPath);
            locked = false;
          } else {
            await handle.close();
            try {
              await NodeFSP.unlink(indexPath);
            } catch (error) {
              if (!isErrno(error, "ENOENT")) throw error;
            }
            await NodeFSP.unlink(lockPath);
            locked = false;
          }
        } catch (error) {
          await handle.close().catch(() => undefined);
          if (locked) {
            await NodeFSP.unlink(lockPath).catch(() => undefined);
          }
          throw error;
        }
      },
      catch: (cause) =>
        isErrno(cause, "EEXIST")
          ? new VcsProcessExitError({
              operation: input.operation,
              command: "git restore",
              cwd: input.snapshot.cwd,
              exitCode: 128,
              detail: VcsProcess.GIT_INDEX_LOCKED_DETAIL,
              failureKind: "command-failed",
            })
          : toFidelityError(
              input.operation,
              "restore-fidelity-index",
              input.snapshot.cwd,
              "Could not restore raw Git index.",
            ),
    });
  },
);

export const verifyRepoFidelity = Effect.fn("GitVcsDriver.verifyRepoFidelity")(function* (input: {
  readonly snapshot: RepoFidelitySnapshot;
  readonly currentHead: string | null;
  readonly currentUntrackedPaths: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly currentIgnoredDirs?: ReadonlySet<string>;
  readonly currentIgnoredFiles?: ReadonlySet<string>;
  readonly requireExactIgnoredSets?: boolean;
}): Effect.fn.Return<boolean, never> {
  if (input.currentHead !== input.snapshot.headCommit) {
    return false;
  }
  if (input.currentUntrackedPaths.length !== input.snapshot.untrackedPaths.length) {
    return false;
  }
  for (let i = 0; i < input.snapshot.untrackedPaths.length; i += 1) {
    if (input.currentUntrackedPaths[i] !== input.snapshot.untrackedPaths[i]) {
      return false;
    }
  }
  if (input.requireExactIgnoredSets === true) {
    if (
      input.currentIgnoredDirs === undefined ||
      input.currentIgnoredFiles === undefined ||
      !setsEqual(input.currentIgnoredDirs, input.snapshot.ignoredDirs) ||
      !setsEqual(input.currentIgnoredFiles, input.snapshot.ignoredFiles)
    ) {
      return false;
    }
  }

  return yield* Effect.tryPromise({
    try: async () => {
      const workspaceRootReal = await resolveWorkspaceRootReal(input.snapshot.workspaceRoot);
      const rootStat = await NodeFSP.lstat(workspaceRootReal);
      if (input.platform !== "win32" && (rootStat.mode & 0o7777) !== input.snapshot.rootMode) {
        return false;
      }

      // 1. Verify raw .git/index exact bytes + SHA-256 digest (covers intent-to-add, force-added, flags).
      if (input.snapshot.index.exists) {
        const indexStat = await NodeFSP.lstat(input.snapshot.indexPath);
        if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
          return false;
        }
        const { size, sha256 } = await hashFileNoFollow(input.snapshot.indexPath);
        if (
          size !== input.snapshot.index.bytes.byteLength ||
          sha256 !== input.snapshot.index.sha256
        ) {
          return false;
        }
      } else {
        try {
          await NodeFSP.lstat(input.snapshot.indexPath);
          return false;
        } catch (error) {
          if (!isErrno(error, "ENOENT")) return false;
        }
      }

      // 2. Verify explicit absent entries without following ancestor symlinks.
      let expectedNonAbsentCount = 0;
      for (const [relPath, expected] of input.snapshot.entries) {
        if (expected.kind === "absent") {
          const resolved = await resolveSafeTargetInWorkspace(workspaceRootReal, relPath, {
            allowMissingAncestors: true,
            allowNonDirAncestors: true,
          });
          if (resolved.status === "ready") {
            try {
              await NodeFSP.lstat(resolved.fullPath);
              return false;
            } catch (error) {
              if (!isErrno(error, "ENOENT", "ENOTDIR")) return false;
            }
          }
          continue;
        }
        expectedNonAbsentCount += 1;
      }

      // 3. Walk the full workspace tree without following symlinks and verify 1-to-1 equality.
      let visitedCount = 0;
      const shouldSkip = (relPath: string): boolean =>
        isExcludedPath(relPath, input.snapshot.excludePaths) ||
        input.snapshot.ignoredDirs.has(relPath) ||
        input.snapshot.ignoredFiles.has(relPath) ||
        input.snapshot.nestedRepoDirs.has(relPath);

      const walkVerify = async (
        dirRelPath: string | null,
        dirRealPath: string,
      ): Promise<boolean> => {
        const names = await NodeFSP.readdir(dirRealPath);
        for (const name of names) {
          if (dirRelPath === null && name === ".git") continue;
          if (
            name === "" ||
            name === "." ||
            name === ".." ||
            name.includes("/") ||
            name.includes("\0")
          ) {
            return false;
          }
          const childRelPath = dirRelPath === null ? name : `${dirRelPath}/${name}`;
          if (shouldSkip(childRelPath)) continue;

          const expected = input.snapshot.entries.get(childRelPath);
          if (expected === undefined || expected.kind === "absent") {
            return false;
          }
          visitedCount += 1;

          const childFullPath = NodePath.join(dirRealPath, name);
          const stat = await NodeFSP.lstat(childFullPath);

          if (expected.kind === "directory") {
            if (!stat.isDirectory()) return false;
            if (input.platform !== "win32" && (stat.mode & 0o7777) !== expected.mode) {
              return false;
            }
            const childRealPath = await NodeFSP.realpath(childFullPath);
            if (!isStrictDescendantPath(workspaceRootReal, childRealPath)) {
              return false;
            }
            if (!(await walkVerify(childRelPath, childRealPath))) {
              return false;
            }
            continue;
          }

          if (expected.kind === "symlink") {
            if (!stat.isSymbolicLink()) return false;
            const target = await NodeFSP.readlink(childFullPath);
            if (target !== expected.target) return false;
            continue;
          }

          if (!stat.isFile()) return false;
          if (input.platform !== "win32" && (stat.mode & 0o7777) !== expected.mode) {
            return false;
          }
          if (stat.size !== expected.size) return false;
          const { size, sha256 } = await hashFileNoFollow(childFullPath);
          if (size !== expected.size || sha256 !== expected.sha256) {
            return false;
          }
        }
        return true;
      };

      if (!(await walkVerify(null, workspaceRootReal))) {
        return false;
      }
      if (visitedCount !== expectedNonAbsentCount) {
        return false;
      }

      // 4. Confirm pre-existing ignored files still exist without following ancestor symlinks,
      //    caching validated ancestor directories so large ignored sets do not repeat realpath.
      const validatedParentDirs = new Map<string, string>();
      validatedParentDirs.set("", workspaceRootReal);
      for (const rawIgnoredPath of input.snapshot.preRestoreIgnoredCwdPaths) {
        const relPath = rawIgnoredPath.endsWith("/") ? rawIgnoredPath.slice(0, -1) : rawIgnoredPath;
        if (relPath.length === 0) continue;
        const lastSlash = relPath.lastIndexOf("/");
        const parentRel = lastSlash === -1 ? "" : relPath.slice(0, lastSlash);
        const leafName = lastSlash === -1 ? relPath : relPath.slice(lastSlash + 1);
        let parentReal = validatedParentDirs.get(parentRel);
        if (parentReal === undefined) {
          const resolved = await resolveSafeTargetInWorkspace(workspaceRootReal, relPath);
          if (resolved.status !== "ready") return false;
          parentReal = resolved.parentDir;
          validatedParentDirs.set(parentRel, parentReal);
        } else {
          validateRelativeWorkspacePath(relPath);
        }
        const fullPath = NodePath.join(parentReal, leafName);
        if (!isStrictDescendantPath(workspaceRootReal, fullPath)) return false;
        await NodeFSP.lstat(fullPath);
      }

      // 5. Confirm skipped nested repositories still exist as directories containing `.git`.
      for (const nestedDir of input.snapshot.nestedRepoDirs) {
        const resolved = await resolveSafeTargetInWorkspace(workspaceRootReal, nestedDir);
        if (resolved.status !== "ready") return false;
        const stat = await NodeFSP.lstat(resolved.fullPath);
        if (!stat.isDirectory() || !(await hasDotGitEntry(resolved.fullPath))) {
          return false;
        }
      }

      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
});
