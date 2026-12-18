// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The Clerk bridge locks the token file synchronously before ready and runs Promise-based IPC storage timeouts outside an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

// electron-store chmods every write to 0666; the private directory protects tokens during writes.
const CLERK_TOKEN_DIRECTORY_MODE = 0o700;
const CLERK_TOKEN_FILE_MODE = 0o600;
const CLERK_TOKEN_DIRECTORY_NAME = "clerk";
const CLERK_TOKEN_FILE_NAME = "clerk-tokens.json";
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
  return {
    getItem: (key) =>
      restrictAfter("getItem", () => storage.getItem(key), tighten, timeoutMs, onTimeout),
    setItem: (key, value) =>
      restrictAfter("setItem", () => storage.setItem(key, value), tighten, timeoutMs, onTimeout),
    removeItem: (key) =>
      restrictAfter("removeItem", () => storage.removeItem(key), tighten, timeoutMs, onTimeout),
  };
}
