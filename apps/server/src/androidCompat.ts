// @effect-diagnostics nodeBuiltinImport:off -- Runs before CLI dispatch without loading the Effect graph.
// @effect-diagnostics globalDate:off -- Bounded cross-process lock deadline without an Effect clock.
// @effect-diagnostics globalTimers:off -- Bounded async lock retry backoff without an Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const requireBuiltin = NodeModule.createRequire(import.meta.url);

const PATCHED_SYMBOL = Symbol.for("t3code.androidHardlinkFallbackPatched");
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 25;

let stageCounter = 0;
let syncSleepView: Int32Array | null = null;

type PathLike = Parameters<typeof import("node:fs").link>[0];
type NoParamCallback = Parameters<typeof import("node:fs").link>[2];

type PatchableFs = {
  link: (existingPath: PathLike, newPath: PathLike, callback: NoParamCallback) => void;
  linkSync: (existingPath: PathLike, newPath: PathLike) => void;
  copyFile: (src: PathLike, dest: PathLike, mode: number, callback: NoParamCallback) => void;
  copyFileSync: (src: PathLike, dest: PathLike, mode?: number) => void;
  lstatSync: (path: PathLike) => unknown;
  mkdirSync: (path: PathLike, options?: { readonly mode?: number }) => string | undefined | void;
  readdirSync: (path: PathLike) => Array<string>;
  renameSync: (oldPath: PathLike, newPath: PathLike) => void;
  rmdirSync: (path: PathLike) => void;
  unlinkSync: (path: PathLike) => void;
  writeFileSync: (path: PathLike, data: string, options?: { readonly mode?: number }) => void;
  readonly constants: { readonly COPYFILE_EXCL: number };
  readonly promises: {
    link: (existingPath: PathLike, newPath: PathLike) => Promise<void>;
    copyFile: (src: PathLike, dest: PathLike, mode?: number) => Promise<void>;
  };
  [PATCHED_SYMBOL]?: boolean;
};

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

function bootEpochSeconds(): number {
  try {
    const uptime = NodeOS.uptime();
    if (Number.isFinite(uptime) && uptime > 0) {
      return Math.round(Date.now() / 1000 - uptime);
    }
  } catch {
    // Restricted /proc/uptime on some Android kernels; fall back to PID-only liveness checks.
  }
  return 0;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function createEexistError(existingPath: string, newPath: string): NodeJS.ErrnoException {
  const error = new Error(
    `EEXIST: file already exists, link '${existingPath}' -> '${newPath}'`,
  ) as NodeJS.ErrnoException & { dest?: string };
  error.code = "EEXIST";
  error.errno = -NodeOS.constants.errno.EEXIST;
  error.syscall = "link";
  error.path = existingPath;
  error.dest = newPath;
  return error;
}

function createLockTimeoutError(lockDir: string): NodeJS.ErrnoException {
  const error = new Error(
    `EBUSY: timed out waiting for hardlink fallback lock '${lockDir}'`,
  ) as NodeJS.ErrnoException;
  error.code = "EBUSY";
  error.errno = -NodeOS.constants.errno.EBUSY;
  error.syscall = "link";
  error.path = lockDir;
  return error;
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

function removeEmptyDir(fs: PatchableFs, dirPath: string): void {
  try {
    fs.rmdirSync(dirPath);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
      throw error;
    }
  }
}

function resolveStagePaths(destPath: string): {
  readonly stagePath: string;
  readonly lockDir: string;
} {
  const dir = NodePath.dirname(destPath);
  const base = NodePath.basename(destPath);
  const random = NodeCrypto.randomBytes(6).toString("hex");
  stageCounter += 1;
  const stagePath = NodePath.join(dir, `.t3-link-${process.pid}-${stageCounter}-${random}.tmp`);
  const lockHash = NodeCrypto.createHash("sha256").update(base).digest("hex").slice(0, 32);
  const lockDir = NodePath.join(dir, `.t3-link-${lockHash}.lock`);
  return { stagePath, lockDir };
}

function createLockCandidate(
  fs: PatchableFs,
  lockDir: string,
): { readonly owner: string; readonly candidateDir: string } {
  const owner = `${process.pid}.${bootEpochSeconds()}.${NodeCrypto.randomBytes(8).toString("hex")}`;
  const candidateDir = `${lockDir}.${owner}`;
  fs.mkdirSync(candidateDir, { mode: 0o700 });
  try {
    fs.writeFileSync(NodePath.join(candidateDir, owner), "", { mode: 0o600 });
  } catch (error) {
    cleanupLockCandidate(fs, candidateDir, owner);
    throw error;
  }
  return { owner, candidateDir };
}

function cleanupLockCandidate(fs: PatchableFs, candidateDir: string, owner: string): void {
  unlinkIgnoreEnoent(fs, NodePath.join(candidateDir, owner));
  removeEmptyDir(fs, candidateDir);
}

function releaseLock(fs: PatchableFs, lockDir: string, owner: string): void {
  unlinkIgnoreEnoent(fs, NodePath.join(lockDir, owner));
  removeEmptyDir(fs, lockDir);
}

function tryClearStaleLock(fs: PatchableFs, lockDir: string): boolean {
  let owners: Array<string>;
  try {
    owners = fs.readdirSync(lockDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }

  if (owners.length === 0) {
    removeEmptyDir(fs, lockDir);
    return true;
  }

  if (owners.length !== 1) return false;

  const previous = owners[0]!;
  const [pidText, bootText] = previous.split(".");
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;

  const ownerBoot = Number(bootText);
  const currentBoot = bootEpochSeconds();
  const fromEarlierBoot =
    currentBoot > 0 &&
    Number.isSafeInteger(ownerBoot) &&
    ownerBoot > 0 &&
    Math.abs(ownerBoot - currentBoot) > 60;
  if (!fromEarlierBoot && isProcessAlive(pid)) return false;

  unlinkIgnoreEnoent(fs, NodePath.join(lockDir, previous));
  removeEmptyDir(fs, lockDir);
  return true;
}

// Acquire the per-destination lock via populated-directory rename so publish checks and the
// final atomic rename run synchronously without yielding to the event loop.
function tryAcquireAndPublish(
  fs: PatchableFs,
  destPath: string,
  stagePath: string,
  lockDir: string,
  candidateDir: string,
  owner: string,
): "published" | "exists" | "contended" {
  try {
    fs.renameSync(candidateDir, lockDir);
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST" || code === "ENOTEMPTY") {
      return "contended";
    }
    throw error;
  }

  try {
    if (pathExists(fs, destPath)) {
      return "exists";
    }
    fs.renameSync(stagePath, destPath);
    return "published";
  } finally {
    releaseLock(fs, lockDir, owner);
  }
}

function delaySync(ms: number): void {
  syncSleepView ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(syncSleepView, 0, 0, ms);
}

function delayAsync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function publishStagedSync(
  fs: PatchableFs,
  srcPath: string,
  destPath: string,
  stagePath: string,
  lockDir: string,
): void {
  const { owner, candidateDir } = createLockCandidate(fs, lockDir);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let candidateMoved = false;
  let retryMs = LOCK_RETRY_MIN_MS;
  try {
    while (true) {
      const result = tryAcquireAndPublish(fs, destPath, stagePath, lockDir, candidateDir, owner);
      if (result === "published") {
        candidateMoved = true;
        return;
      }
      if (result === "exists") {
        candidateMoved = true;
        throw createEexistError(srcPath, destPath);
      }
      const cleared = tryClearStaleLock(fs, lockDir);
      if (Date.now() >= deadline) {
        throw createLockTimeoutError(lockDir);
      }
      if (!cleared) {
        delaySync(retryMs);
        retryMs = Math.min(retryMs * 2, LOCK_RETRY_MAX_MS);
      }
    }
  } finally {
    if (!candidateMoved) {
      cleanupLockCandidate(fs, candidateDir, owner);
    }
  }
}

async function publishStagedAsync(
  fs: PatchableFs,
  srcPath: string,
  destPath: string,
  stagePath: string,
  lockDir: string,
): Promise<void> {
  const { owner, candidateDir } = createLockCandidate(fs, lockDir);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let candidateMoved = false;
  let retryMs = LOCK_RETRY_MIN_MS;
  try {
    while (true) {
      const result = tryAcquireAndPublish(fs, destPath, stagePath, lockDir, candidateDir, owner);
      if (result === "published") {
        candidateMoved = true;
        return;
      }
      if (result === "exists") {
        candidateMoved = true;
        throw createEexistError(srcPath, destPath);
      }
      const cleared = tryClearStaleLock(fs, lockDir);
      if (Date.now() >= deadline) {
        throw createLockTimeoutError(lockDir);
      }
      if (!cleared) {
        await delayAsync(retryMs);
        retryMs = Math.min(retryMs * 2, LOCK_RETRY_MAX_MS);
      }
    }
  } finally {
    if (!candidateMoved) {
      cleanupLockCandidate(fs, candidateDir, owner);
    }
  }
}

function stageAndPublishSync(fs: PatchableFs, existingPath: PathLike, newPath: PathLike): void {
  const srcPath = pathLikeToString(existingPath);
  const destPath = pathLikeToString(newPath);
  if (pathExists(fs, destPath)) {
    throw createEexistError(srcPath, destPath);
  }
  const { stagePath, lockDir } = resolveStagePaths(destPath);
  let published = false;
  try {
    fs.copyFileSync(existingPath, stagePath, fs.constants.COPYFILE_EXCL);
    publishStagedSync(fs, srcPath, destPath, stagePath, lockDir);
    published = true;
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
  copyStage: (src: PathLike, stagePath: string, mode: number) => Promise<void>,
): Promise<void> {
  const srcPath = pathLikeToString(existingPath);
  const destPath = pathLikeToString(newPath);
  if (pathExists(fs, destPath)) {
    throw createEexistError(srcPath, destPath);
  }
  const { stagePath, lockDir } = resolveStagePaths(destPath);
  let published = false;
  try {
    await copyStage(existingPath, stagePath, fs.constants.COPYFILE_EXCL);
    await publishStagedAsync(fs, srcPath, destPath, stagePath, lockDir);
    published = true;
  } finally {
    if (!published) {
      unlinkIgnoreEnoent(fs, stagePath);
    }
  }
}

/**
 * Android SELinux blocks hardlinks (`link(2)` fails with EACCES/EPERM).
 * Fall back to copying into a sibling staging file and publishing atomically under a
 * per-destination lock so partial files are never exposed and `EEXIST` semantics hold.
 */
export function patchAndroidHardlinkFallback(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform: NodeJS.Platform = process.platform,
  fsModule?: PatchableFs,
): void {
  if (platform !== "android") return;

  const isBuiltinFs = fsModule === undefined;
  const fs = fsModule ?? (requireBuiltin("node:fs") as PatchableFs);
  if (fs[PATCHED_SYMBOL]) return;
  fs[PATCHED_SYMBOL] = true;

  const origLink = fs.link;
  const origLinkSync = fs.linkSync;
  const origPromisesLink = fs.promises.link;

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
        void stageAndPublishAsync(fs, existingPath, newPath, copyViaCallback).then(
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
        stageAndPublishSync(fs, existingPath, newPath);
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
        await stageAndPublishAsync(fs, existingPath, newPath, (src, stagePath, mode) =>
          fs.promises.copyFile(src, stagePath, mode),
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
