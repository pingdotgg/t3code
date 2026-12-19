// @effect-diagnostics nodeBuiltinImport:off -- Runs before CLI dispatch without loading the Effect graph.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const requireBuiltin = NodeModule.createRequire(import.meta.url);

const PATCHED_SYMBOL = Symbol.for("t3code.androidHardlinkFallbackPatched");
const ANDROID_LIBC_LIBRARY = "t3-android-libc";
// Linux/Android bionic constants: AT_FDCWD (-100) and RENAME_NOREPLACE (1 << 0).
const AT_FDCWD = -100;
const RENAME_NOREPLACE = 1;

let stageCounter = 0;
let errnoCodeToName: ReadonlyMap<number, string> | null = null;
let cachedRenameAt2: RenameNoReplaceFn | null | undefined;

type PathLike = Parameters<typeof import("node:fs").link>[0];
type NoParamCallback = Parameters<typeof import("node:fs").link>[2];

/** Atomically renames `oldPath` to `newPath` only if `newPath` does not exist; throws `EEXIST` otherwise. */
export type RenameNoReplaceFn = (oldPath: string, newPath: string) => void;

type PatchableFs = {
  link: (existingPath: PathLike, newPath: PathLike, callback: NoParamCallback) => void;
  linkSync: (existingPath: PathLike, newPath: PathLike) => void;
  copyFile: (src: PathLike, dest: PathLike, mode: number, callback: NoParamCallback) => void;
  copyFileSync: (src: PathLike, dest: PathLike, mode?: number) => void;
  lstatSync: (path: PathLike) => unknown;
  unlinkSync: (path: PathLike) => void;
  readonly constants: { readonly COPYFILE_EXCL: number };
  readonly promises: {
    link: (existingPath: PathLike, newPath: PathLike) => Promise<void>;
    copyFile: (src: PathLike, dest: PathLike, mode?: number) => Promise<void>;
  };
  [PATCHED_SYMBOL]?: boolean;
};

type PatchOptions = {
  readonly renameNoReplace?: RenameNoReplaceFn | null;
};

const RENAMEAT2_UNAVAILABLE = Symbol("t3code.renameat2Unavailable");

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" ? code : undefined;
}

function isHardlinkBlocked(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EACCES" || code === "EPERM";
}

function pathLikeToString(value: PathLike): string {
  if (typeof value === "string") return value;
  if (value instanceof URL) return NodeURL.fileURLToPath(value);
  return value.toString("utf8");
}

function resolveErrnoName(errnoCode: number): string {
  if (errnoCodeToName === null) {
    const map = new Map<number, string>();
    for (const [name, num] of Object.entries(NodeOS.constants.errno)) {
      if (typeof num === "number" && !map.has(num)) {
        map.set(num, name);
      }
    }
    errnoCodeToName = map;
  }
  return errnoCodeToName.get(errnoCode) ?? "UNKNOWN";
}

function createErrnoError(
  errnoCode: number,
  errnoMessage: string,
  existingPath: string,
  newPath: string,
): NodeJS.ErrnoException {
  const code = resolveErrnoName(errnoCode);
  const error = new Error(
    `${code}: ${errnoMessage || "file operation failed"}, link '${existingPath}' -> '${newPath}'`,
  ) as NodeJS.ErrnoException & { dest?: string };
  error.code = code;
  error.errno = -errnoCode;
  error.syscall = "link";
  error.path = existingPath;
  error.dest = newPath;
  return error;
}

function createEexistError(existingPath: string, newPath: string): NodeJS.ErrnoException {
  return createErrnoError(
    NodeOS.constants.errno.EEXIST,
    "file already exists",
    existingPath,
    newPath,
  );
}

function pathExists(fs: PatchableFs, targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function unlinkIgnoreEnoent(fs: PatchableFs, filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function createStagePath(destPath: string): string {
  const dir = NodePath.dirname(destPath);
  const random = NodeCrypto.randomBytes(6).toString("hex");
  stageCounter += 1;
  return NodePath.join(dir, `.t3-link-${process.pid}-${stageCounter}-${random}.tmp`);
}

function loadAndroidRenameNoReplace(): RenameNoReplaceFn | null {
  if (cachedRenameAt2 !== undefined) return cachedRenameAt2;
  try {
    const { DataType, load, open } = requireBuiltin("ffi-rs") as typeof import("ffi-rs");
    open({ library: ANDROID_LIBC_LIBRARY, path: "libc.so" });
    cachedRenameAt2 = (oldPath: string, newPath: string) => {
      let result:
        | number
        | { readonly value: number; readonly errnoCode: number; readonly errnoMessage: string };
      try {
        result = load({
          library: ANDROID_LIBC_LIBRARY,
          funcName: "renameat2",
          retType: DataType.I32,
          paramsType: [DataType.I32, DataType.String, DataType.I32, DataType.String, DataType.I32],
          paramsValue: [AT_FDCWD, oldPath, AT_FDCWD, newPath, RENAME_NOREPLACE],
          errno: true,
        });
      } catch {
        // Bionic added renameat2 in Android 11 (API 30); fail closed if the symbol is absent.
        cachedRenameAt2 = null;
        throw RENAMEAT2_UNAVAILABLE;
      }
      if (typeof result === "number") {
        if (result !== 0) {
          throw createErrnoError(NodeOS.constants.errno.EIO, "renameat2 failed", oldPath, newPath);
        }
        return;
      }
      if (result.value !== 0) {
        throw createErrnoError(result.errnoCode, result.errnoMessage, oldPath, newPath);
      }
    };
  } catch {
    cachedRenameAt2 = null;
  }
  return cachedRenameAt2;
}

function resolveRenameNoReplace(
  override: RenameNoReplaceFn | null | undefined,
): RenameNoReplaceFn | null {
  if (override !== undefined) return override;
  return loadAndroidRenameNoReplace();
}

function stageAndPublishSync(
  fs: PatchableFs,
  existingPath: PathLike,
  newPath: PathLike,
  originalError: unknown,
  renameNoReplaceOverride: RenameNoReplaceFn | null | undefined,
): void {
  const renameNoReplace = resolveRenameNoReplace(renameNoReplaceOverride);
  if (!renameNoReplace) throw originalError;

  const srcPath = pathLikeToString(existingPath);
  const destPath = pathLikeToString(newPath);
  if (pathExists(fs, destPath)) {
    throw createEexistError(srcPath, destPath);
  }

  const stagePath = createStagePath(destPath);
  let published = false;
  try {
    fs.copyFileSync(existingPath, stagePath, fs.constants.COPYFILE_EXCL);
    renameNoReplace(stagePath, destPath);
    published = true;
  } catch (error) {
    if (error === RENAMEAT2_UNAVAILABLE) throw originalError;
    throw error;
  } finally {
    if (!published) {
      unlinkIgnoreEnoent(fs, stagePath);
    }
  }
}

async function stageAndPublishAsync(
  fs: PatchableFs,
  existingPath: PathLike,
  newPath: PathLike,
  originalError: unknown,
  renameNoReplaceOverride: RenameNoReplaceFn | null | undefined,
  copyStage: (src: PathLike, stagePath: string, mode: number) => Promise<void>,
): Promise<void> {
  const renameNoReplace = resolveRenameNoReplace(renameNoReplaceOverride);
  if (!renameNoReplace) throw originalError;

  const srcPath = pathLikeToString(existingPath);
  const destPath = pathLikeToString(newPath);
  if (pathExists(fs, destPath)) {
    throw createEexistError(srcPath, destPath);
  }

  const stagePath = createStagePath(destPath);
  let published = false;
  try {
    await copyStage(existingPath, stagePath, fs.constants.COPYFILE_EXCL);
    renameNoReplace(stagePath, destPath);
    published = true;
  } catch (error) {
    if (error === RENAMEAT2_UNAVAILABLE) throw originalError;
    throw error;
  } finally {
    if (!published) {
      unlinkIgnoreEnoent(fs, stagePath);
    }
  }
}

/**
 * Android SELinux blocks hardlinks (`link(2)` fails with EACCES/EPERM).
 * Copy into a sibling staging file and publish atomically with Linux `renameat2(RENAME_NOREPLACE)`
 * so partial files are never exposed and no-replace `EEXIST` semantics hold against any writer.
 */
export function patchAndroidHardlinkFallback(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform: NodeJS.Platform = process.platform,
  fsModule?: PatchableFs,
  options?: PatchOptions,
): void {
  if (platform !== "android") return;

  const isBuiltinFs = fsModule === undefined;
  const fs = fsModule ?? (requireBuiltin("node:fs") as PatchableFs);
  if (fs[PATCHED_SYMBOL]) return;
  fs[PATCHED_SYMBOL] = true;

  const origLink = fs.link;
  const origLinkSync = fs.linkSync;
  const origPromisesLink = fs.promises.link;
  const renameNoReplaceOverride = options?.renameNoReplace;

  fs.link = function patchedLink(existingPath, newPath, callback) {
    origLink(existingPath, newPath, (err) => {
      if (err && isHardlinkBlocked(err)) {
        const copyViaCallback = (src: PathLike, stagePath: string, mode: number) =>
          new Promise<void>((resolve, reject) => {
            fs.copyFile(src, stagePath, mode, (copyErr) => {
              if (copyErr) reject(copyErr);
              else resolve();
            });
          });
        void stageAndPublishAsync(
          fs,
          existingPath,
          newPath,
          err,
          renameNoReplaceOverride,
          copyViaCallback,
        ).then(
          () => callback(null),
          (fallbackErr) => callback(fallbackErr as NodeJS.ErrnoException),
        );
        return;
      }
      callback(err);
    });
  };

  fs.linkSync = function patchedLinkSync(existingPath, newPath) {
    try {
      origLinkSync(existingPath, newPath);
    } catch (err) {
      if (isHardlinkBlocked(err)) {
        stageAndPublishSync(fs, existingPath, newPath, err, renameNoReplaceOverride);
        return;
      }
      throw err;
    }
  };

  fs.promises.link = async function patchedPromisesLink(existingPath, newPath) {
    try {
      await origPromisesLink(existingPath, newPath);
    } catch (err) {
      if (isHardlinkBlocked(err)) {
        await stageAndPublishAsync(
          fs,
          existingPath,
          newPath,
          err,
          renameNoReplaceOverride,
          (src, stagePath, mode) => fs.promises.copyFile(src, stagePath, mode),
        );
        return;
      }
      throw err;
    }
  };

  if (isBuiltinFs) {
    NodeModule.syncBuiltinESMExports();
  }
}
