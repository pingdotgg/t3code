// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The Clerk bridge locks the token file synchronously before ready and runs Promise-based IPC storage timeouts outside an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

// electron-store chmods every write to 0666; the private directory protects tokens during writes.
const CLERK_TOKEN_DIRECTORY_MODE = 0o700;
const CLERK_TOKEN_FILE_MODE = 0o600;
const CLERK_TOKEN_DIRECTORY_NAME = "clerk";
const CLERK_TOKEN_FILE_NAME = "clerk-tokens.json";
const ENCRYPTED_TOKEN_PREFIX = "enc:";
// Keep below client-runtime's 4 s Clerk token read timeout so a blocked OS keychain
// surfaces a storage timeout instead of stalling token acquisition silently.
const DEFAULT_CLERK_TOKEN_STORAGE_TIMEOUT_MS = 3_500;

type Awaitable<T> = T | Promise<T>;

export type ClerkTokenStorageOperation = "getItem" | "setItem" | "removeItem";

export interface ClerkTokenStorageTimeoutInfo {
  readonly operation: ClerkTokenStorageOperation;
  readonly timeoutMs: number;
}

export interface ClerkTokenStorageOptions {
  readonly timeoutMs?: number;
  readonly onTimeout?: (info: ClerkTokenStorageTimeoutInfo) => void;
  /**
   * Returns an in-flight OS keychain availability probe (e.g. macOS Keychain authorization after a
   * self-signed update) to await before starting the storage read/write timeout.
   */
  readonly getPendingAvailabilityProbe?: () => Promise<boolean> | null;
}

export class ClerkTokenStorageTimeoutError extends Schema.TaggedError<
  ClerkTokenStorageTimeoutError,
  { readonly brand: unique symbol }
>()("ClerkTokenStorageTimeoutError", {
  operation: Schema.Literals(["getItem", "setItem", "removeItem"]),
  timeoutMs: Schema.Number,
}) {
  override get message(): string {
    return `Timed out during Clerk token storage ${this.operation} after ${this.timeoutMs}ms (OS keychain may be locked or waiting for authorization).`;
  }
}

export interface ClerkTokenStorage {
  readonly getItem: (key: string) => Awaitable<string | null>;
  readonly setItem: (key: string, value: string) => Awaitable<void>;
  readonly removeItem: (key: string) => Awaitable<void>;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function lstatIfExists(path: string): NodeFS.Stats | undefined {
  try {
    return NodeFS.lstatSync(path);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
}

function assertRegularFile(path: string, stat: NodeFS.Stats): void {
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Clerk token file "${path}" must be a regular file.`);
  }
}

function restrictClerkTokenFile(path: string): void {
  const stat = lstatIfExists(path);
  if (stat === undefined) return;
  assertRegularFile(path, stat);
  if ((stat.mode & 0o777) === CLERK_TOKEN_FILE_MODE) return;
  NodeFS.chmodSync(path, CLERK_TOKEN_FILE_MODE);
}

function migrateLegacyClerkTokenFile(stateDir: string, directory: string): void {
  const legacyPath = NodePath.join(stateDir, CLERK_TOKEN_FILE_NAME);
  const tokenPath = NodePath.join(directory, CLERK_TOKEN_FILE_NAME);
  const legacy = lstatIfExists(legacyPath);
  if (legacy !== undefined) {
    assertRegularFile(legacyPath, legacy);
    NodeFS.chmodSync(legacyPath, CLERK_TOKEN_FILE_MODE);
  }

  const destination = lstatIfExists(tokenPath);
  if (destination === undefined) {
    if (legacy === undefined) return;
    try {
      NodeFS.copyFileSync(legacyPath, tokenPath, NodeFS.constants.COPYFILE_EXCL);
      NodeFS.chmodSync(tokenPath, CLERK_TOKEN_FILE_MODE);
      NodeFS.unlinkSync(legacyPath);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
    return;
  }

  assertRegularFile(tokenPath, destination);
  NodeFS.chmodSync(tokenPath, CLERK_TOKEN_FILE_MODE);
  if (legacy === undefined) return;
  try {
    NodeFS.unlinkSync(legacyPath);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
}

function restrictAfter<T>(
  operation: ClerkTokenStorageOperation,
  run: () => Awaitable<T>,
  tighten: () => void,
  timeoutMs: number,
  onTimeout?: (info: ClerkTokenStorageTimeoutInfo) => void,
): Awaitable<T> {
  let result: Awaitable<T>;
  try {
    result = run();
  } catch (error) {
    tighten();
    throw error;
  }
  if (!(result instanceof Promise)) {
    tighten();
    return result;
  }
  const settled = result.finally(tighten);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return settled;
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        onTimeout?.({ operation, timeoutMs });
      } catch {
        // Keep timeout rejection intact even if the warning callback fails.
      }
      reject(new ClerkTokenStorageTimeoutError({ operation, timeoutMs }));
    }, timeoutMs);
    timer.unref?.();
    settled.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isEncryptedRegularTokenFile(path: string, key: string): boolean {
  const stat = lstatIfExists(path);
  if (stat === undefined) return false;
  assertRegularFile(path, stat);
  try {
    const raw = NodeFS.readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return false;
    const value = (parsed as Record<string, unknown>)[key];
    return typeof value === "string" && value.startsWith(ENCRYPTED_TOKEN_PREFIX);
  } catch {
    return false;
  }
}

function runAfterPendingProbe<T>(
  operation: ClerkTokenStorageOperation,
  pendingProbe: Promise<boolean> | null,
  run: () => Awaitable<T>,
  tighten: () => void,
  timeoutMs: number,
  onTimeout: ((info: ClerkTokenStorageTimeoutInfo) => void) | undefined,
  returnNullWhenUnavailable = false,
): Awaitable<T> {
  if (pendingProbe === null) {
    return restrictAfter(operation, run, tighten, timeoutMs, onTimeout);
  }
  return pendingProbe
    .then(
      (available) => available,
      () => false,
    )
    .then((available) => {
      if (!available && returnNullWhenUnavailable) {
        tighten();
        return null as T;
      }
      return restrictAfter(operation, run, tighten, timeoutMs, onTimeout);
    });
}

/** Opens Clerk token storage in a private directory and keeps the file at `0600`. */
export function openClerkTokenStorage(
  stateDir: string,
  createStorage: (directory: string) => ClerkTokenStorage,
  userDataPath = ".",
  options?: ClerkTokenStorageOptions,
): ClerkTokenStorage {
  const absoluteStateDir = NodePath.resolve(stateDir);
  const directory = NodePath.join(absoluteStateDir, CLERK_TOKEN_DIRECTORY_NAME);
  NodeFS.mkdirSync(directory, { recursive: true, mode: CLERK_TOKEN_DIRECTORY_MODE });
  const stat = NodeFS.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Clerk token directory "${directory}" must be a real directory.`);
  }
  NodeFS.chmodSync(directory, CLERK_TOKEN_DIRECTORY_MODE);
  // electron-store rebases relative paths under Electron userData, not the working directory.
  migrateLegacyClerkTokenFile(NodePath.resolve(userDataPath, stateDir), directory);
  const tokenPath = NodePath.join(directory, CLERK_TOKEN_FILE_NAME);
  restrictClerkTokenFile(tokenPath);

  const storage = createStorage(directory);
  const tighten = () => restrictClerkTokenFile(tokenPath);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CLERK_TOKEN_STORAGE_TIMEOUT_MS;
  const onTimeout = options?.onTimeout;
  const getPendingAvailabilityProbe = options?.getPendingAvailabilityProbe;
  // Keys written in this process may live in @clerk/electron's memoryFallback when OS encryption is
  // unavailable; never block those reads on a background Keychain retry or shadow them with null.
  const sessionKeys = new Set<string>();
  const mutationVersions = new Map<string, number>();
  const nextMutationVersion = (key: string): number => {
    const version = (mutationVersions.get(key) ?? 0) + 1;
    mutationVersions.set(key, version);
    return version;
  };
  return {
    getItem: (key) => {
      const activeProbe = sessionKeys.has(key) ? null : (getPendingAvailabilityProbe?.() ?? null);
      const pendingProbe =
        activeProbe !== null && isEncryptedRegularTokenFile(tokenPath, key) ? activeProbe : null;
      return runAfterPendingProbe(
        "getItem",
        pendingProbe,
        () => storage.getItem(key),
        tighten,
        timeoutMs,
        onTimeout,
        true,
      );
    },
    setItem: (key, value) => {
      const version = nextMutationVersion(key);
      const pendingProbe = sessionKeys.has(key) ? null : (getPendingAvailabilityProbe?.() ?? null);
      const result = runAfterPendingProbe(
        "setItem",
        pendingProbe,
        () => storage.setItem(key, value),
        tighten,
        timeoutMs,
        onTimeout,
      );
      if (result instanceof Promise) {
        return result.then((resolved) => {
          if (mutationVersions.get(key) === version) sessionKeys.add(key);
          return resolved;
        });
      }
      if (mutationVersions.get(key) === version) sessionKeys.add(key);
      return result;
    },
    removeItem: (key) => {
      nextMutationVersion(key);
      sessionKeys.delete(key);
      return restrictAfter(
        "removeItem",
        () => storage.removeItem(key),
        tighten,
        timeoutMs,
        onTimeout,
      );
    },
  };
}
