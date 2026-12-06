// @effect-diagnostics nodeBuiltinImport:off - Recovery fidelity needs lstat, O_CREAT|O_EXCL index lock writes, and SHA-256 hashing.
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

export interface VcsCheckpointRecoveryFidelity {
  readonly cleanup: Effect.Effect<void>;
}

type CapturedWorktreeEntry =
  | { readonly kind: "absent" }
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "symlink"; readonly target: string }
  | {
      readonly kind: "file";
      readonly mode: number;
      readonly size: number;
      readonly sha256: string;
      readonly content:
        | { readonly storage: "memory"; readonly bytes: Uint8Array }
        | { readonly storage: "file"; readonly path: string };
    };

export interface RepoFidelitySnapshot {
  readonly cwd: string;
  readonly realCwd: string;
  readonly topLevel: string;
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

const hashBytes = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const hashFileStream = (
  filePath: string,
): Promise<{ readonly size: number; readonly sha256: string }> =>
  new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    let size = 0;
    const stream = NodeFS.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ size, sha256: hash.digest("hex") });
    });
  });

const copyAndHashFile = (
  sourcePath: string,
  destPath: string,
): Promise<{ readonly size: number; readonly sha256: string }> =>
  new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    let size = 0;
    let settled = false;
    const readStream = NodeFS.createReadStream(sourcePath);
    const writeStream = NodeFS.createWriteStream(destPath, { mode: 0o600 });
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      readStream.destroy();
      writeStream.destroy();
      reject(error);
    };
    readStream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.byteLength;
      hash.update(buf);
    });
    readStream.on("error", fail);
    writeStream.on("error", fail);
    writeStream.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve({ size, sha256: hash.digest("hex") });
    });
    readStream.pipe(writeStream);
  });

const copyFileStream = (sourcePath: string, destPath: string): Promise<void> =>
  NodeFSP.copyFile(sourcePath, destPath);

const ensureSpillDir = async (store: RecoveryFidelityStore): Promise<string> => {
  if (store.spillDir !== undefined) return store.spillDir;
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-recovery-fidelity-"));
  store.spillDir = dir;
  store.tempDirs.add(dir);
  return dir;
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
  readonly headCommit: string | null;
  readonly indexPath: string;
  readonly candidatePaths: ReadonlySet<string>;
  readonly untrackedPaths: ReadonlyArray<string>;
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
      let index: RepoFidelitySnapshot["index"];
      try {
        const bytes = await NodeFSP.readFile(input.indexPath);
        index = { exists: true, bytes, sha256: hashBytes(bytes) };
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          index = { exists: false };
        } else {
          throw error;
        }
      }

      const entries = new Map<string, CapturedWorktreeEntry>();
      const sortedPaths = Array.from(input.candidatePaths).toSorted();
      for (const repoRelPath of sortedPaths) {
        const fullPath = NodePath.join(input.topLevel, repoRelPath);
        let stat: NodeFS.Stats;
        try {
          stat = await NodeFSP.lstat(fullPath);
        } catch (error) {
          if (isErrno(error, "ENOENT", "ENOTDIR")) {
            entries.set(repoRelPath, { kind: "absent" });
            continue;
          }
          throw error;
        }

        if (stat.isSymbolicLink()) {
          const target = await NodeFSP.readlink(fullPath);
          entries.set(repoRelPath, { kind: "symlink", target });
          continue;
        }

        if (stat.isDirectory()) {
          entries.set(repoRelPath, { kind: "directory", mode: stat.mode & 0o7777 });
          continue;
        }

        if (stat.isFile()) {
          const mode = stat.mode & 0o7777;
          if (
            stat.size <= IN_MEMORY_FILE_LIMIT_BYTES &&
            store.inMemoryBytes + stat.size <= IN_MEMORY_TOTAL_LIMIT_BYTES
          ) {
            const bytes = await NodeFSP.readFile(fullPath);
            store.inMemoryBytes += bytes.byteLength;
            entries.set(repoRelPath, {
              kind: "file",
              mode,
              size: bytes.byteLength,
              sha256: hashBytes(bytes),
              content: { storage: "memory", bytes },
            });
          } else {
            const spillDir = await ensureSpillDir(store);
            store.spillCounter += 1;
            const spillPath = NodePath.join(spillDir, `blob-${store.spillCounter}`);
            const { size, sha256 } = await copyAndHashFile(fullPath, spillPath);
            entries.set(repoRelPath, {
              kind: "file",
              mode,
              size,
              sha256,
              content: { storage: "file", path: spillPath },
            });
          }
          continue;
        }

        throw new Error(`Unsupported filesystem entry type at ${repoRelPath}.`);
      }

      return {
        cwd: input.cwd,
        realCwd: input.realCwd,
        topLevel: input.topLevel,
        headCommit: input.headCommit,
        indexPath: input.indexPath,
        index,
        entries,
        untrackedPaths: input.untrackedPaths,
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
        const absentEntries: Array<string> = [];
        const dirEntries: Array<readonly [string, number]> = [];
        const leafEntries: Array<
          readonly [string, Extract<CapturedWorktreeEntry, { readonly kind: "file" | "symlink" }>]
        > = [];

        for (const [repoRelPath, entry] of input.snapshot.entries) {
          if (entry.kind === "absent") {
            absentEntries.push(repoRelPath);
          } else if (entry.kind === "directory") {
            dirEntries.push([repoRelPath, entry.mode]);
          } else {
            leafEntries.push([repoRelPath, entry]);
          }
        }

        // Remove paths that must be absent first (deepest first avoids EEXIST/ENOTDIR on replacements).
        absentEntries.sort((a, b) => b.length - a.length);
        for (const repoRelPath of absentEntries) {
          const fullPath = NodePath.join(input.snapshot.topLevel, repoRelPath);
          let stat: NodeFS.Stats | null = null;
          try {
            stat = await NodeFSP.lstat(fullPath);
          } catch (error) {
            if (isErrno(error, "ENOENT", "ENOTDIR")) continue;
            throw error;
          }
          if (stat.isDirectory()) {
            await NodeFSP.rm(fullPath, { recursive: true, force: true });
          } else {
            await NodeFSP.unlink(fullPath);
          }
        }

        // Ensure directories exist (shallowest first) with original modes.
        dirEntries.sort((a, b) => a[0].length - b[0].length);
        for (const [repoRelPath, mode] of dirEntries) {
          const fullPath = NodePath.join(input.snapshot.topLevel, repoRelPath);
          let stat: NodeFS.Stats | null = null;
          try {
            stat = await NodeFSP.lstat(fullPath);
          } catch (error) {
            if (!isErrno(error, "ENOENT", "ENOTDIR")) throw error;
          }
          if (stat !== null && !stat.isDirectory()) {
            await NodeFSP.unlink(fullPath);
            stat = null;
          }
          if (stat === null) {
            await NodeFSP.mkdir(fullPath, { recursive: true });
          }
          if (input.platform !== "win32" && (stat === null || (stat.mode & 0o7777) !== mode)) {
            await NodeFSP.chmod(fullPath, mode);
          }
        }

        // Restore files and symlinks with exact raw bytes and POSIX modes.
        for (const [repoRelPath, entry] of leafEntries) {
          const fullPath = NodePath.join(input.snapshot.topLevel, repoRelPath);
          const parentDir = NodePath.dirname(fullPath);
          await NodeFSP.mkdir(parentDir, { recursive: true });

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
                await NodeFSP.unlink(fullPath);
              } else if (existing.isDirectory()) {
                await NodeFSP.rm(fullPath, { recursive: true, force: true });
              } else {
                await NodeFSP.unlink(fullPath);
              }
            }
            await NodeFSP.symlink(entry.target, fullPath);
            continue;
          }

          // Unlink any existing file/symlink/dir before writing so we never follow symlinks or hit EACCES on 0444 files.
          if (existing !== null) {
            if (existing.isDirectory()) {
              await NodeFSP.rm(fullPath, { recursive: true, force: true });
            } else {
              await NodeFSP.unlink(fullPath);
            }
          }

          if (entry.content.storage === "memory") {
            await NodeFSP.writeFile(fullPath, entry.content.bytes, { mode: 0o600 });
          } else {
            await copyFileStream(entry.content.path, fullPath);
          }
          if (input.platform !== "win32") {
            await NodeFSP.chmod(fullPath, entry.mode);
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
        const lockPath = `${indexPath}.lock`;
        await NodeFSP.mkdir(NodePath.dirname(indexPath), { recursive: true });
        // Acquire Git's own index.lock protocol (O_CREAT|O_EXCL) so concurrent Git writers are never corrupted.
        const handle = await NodeFSP.open(lockPath, "wx", 0o666);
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

  return yield* Effect.tryPromise({
    try: async () => {
      // 1. Verify raw .git/index exact bytes + SHA-256 digest (covers intent-to-add, force-added, flags).
      if (input.snapshot.index.exists) {
        const currentIndexBytes = await NodeFSP.readFile(input.snapshot.indexPath);
        if (
          currentIndexBytes.byteLength !== input.snapshot.index.bytes.byteLength ||
          hashBytes(currentIndexBytes) !== input.snapshot.index.sha256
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

      // 2. Verify every captured worktree entry's type, raw bytes SHA-256, symlink target, and POSIX mode.
      for (const [repoRelPath, expected] of input.snapshot.entries) {
        const fullPath = NodePath.join(input.snapshot.topLevel, repoRelPath);
        if (expected.kind === "absent") {
          try {
            await NodeFSP.lstat(fullPath);
            return false;
          } catch (error) {
            if (!isErrno(error, "ENOENT", "ENOTDIR")) return false;
          }
          continue;
        }

        const stat = await NodeFSP.lstat(fullPath);
        if (expected.kind === "directory") {
          if (!stat.isDirectory()) return false;
          if (input.platform !== "win32" && (stat.mode & 0o7777) !== expected.mode) {
            return false;
          }
          continue;
        }

        if (expected.kind === "symlink") {
          if (!stat.isSymbolicLink()) return false;
          const target = await NodeFSP.readlink(fullPath);
          if (target !== expected.target) return false;
          continue;
        }

        if (!stat.isFile()) return false;
        if (input.platform !== "win32" && (stat.mode & 0o7777) !== expected.mode) {
          return false;
        }
        if (stat.size !== expected.size) return false;
        if (stat.size <= IN_MEMORY_FILE_LIMIT_BYTES) {
          const bytes = await NodeFSP.readFile(fullPath);
          if (bytes.byteLength !== expected.size || hashBytes(bytes) !== expected.sha256) {
            return false;
          }
        } else {
          const { size, sha256 } = await hashFileStream(fullPath);
          if (size !== expected.size || sha256 !== expected.sha256) {
            return false;
          }
        }
      }
      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
});
