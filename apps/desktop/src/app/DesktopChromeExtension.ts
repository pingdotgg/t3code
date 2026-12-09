// @effect-diagnostics nodeBuiltinImport:off - `node:crypto` fingerprints the bundled extension to skip unchanged copies.
import * as NodeCrypto from "node:crypto";

import {
  CHROME_EXTENSION_FOLDER_NAME,
  CHROME_EXTENSION_STATE_DIR,
} from "@t3tools/shared/chromeExtension";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const STAMP_FILE = ".t3code-fingerprint";

// Startup and "Show extension folder" can sync at once; one at a time keeps the swap whole.
const syncLock = Semaphore.makeUnsafe(1);

/**
 * Chrome loads an unpacked extension from a folder and reloads it from there, so the user points
 * Chrome at a folder outside the app bundle once; renaming, moving or updating the app then only
 * refreshes its files in place.
 */
const stableFolder = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  return environment.path.join(
    environment.stateDir,
    CHROME_EXTENSION_STATE_DIR,
    CHROME_EXTENSION_FOLDER_NAME,
  );
});

const bundledFolder = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  return environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "chrome-extension")
    : environment.path.join(environment.appRoot, "apps/chrome-extension/dist");
});

const fingerprint = Effect.fn("desktop.chromeExtension.fingerprint")(function* (folder: string) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  const files = (yield* fileSystem.readDirectory(folder, { recursive: true })).toSorted();
  for (const file of files) {
    const absolute = environment.path.join(folder, file);
    if ((yield* fileSystem.stat(absolute)).type !== "File") continue;
    hash
      .update(file)
      .update("\0")
      .update(yield* fileSystem.readFile(absolute))
      .update("\0");
  }
  return hash.digest("hex");
});

/** Copies the bundled extension to the stable folder when it changed; returns that folder. */
export const sync = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const source = yield* bundledFolder;
  const target = yield* stableFolder;
  const exists = (path: string) => fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
  if (!(yield* exists(environment.path.join(source, "manifest.json")))) return undefined;
  const wanted = yield* fingerprint(source);
  const stamp = environment.path.join(target, STAMP_FILE);
  const current = yield* fileSystem.readFileString(stamp).pipe(Effect.orElseSucceed(() => ""));
  if (
    current.trim() === wanted &&
    (yield* exists(environment.path.join(target, "manifest.json")))
  ) {
    return target;
  }
  // Built beside the target and swapped in, so Chrome never reads a half-copied folder.
  const suffix = NodeCrypto.randomUUID();
  const staging = `${target}.staging-${suffix}`;
  const previous = `${target}.previous-${suffix}`;
  const parent = environment.path.dirname(target);
  yield* fileSystem.makeDirectory(parent, { recursive: true });
  // A sync that crashed mid-swap leaves its folders behind; none can be in use under the lock.
  const name = environment.path.basename(target);
  for (const entry of yield* fileSystem.readDirectory(parent)) {
    if (entry.startsWith(`${name}.staging`) || entry.startsWith(`${name}.previous`)) {
      yield* fileSystem.remove(environment.path.join(parent, entry), {
        recursive: true,
        force: true,
      });
    }
  }
  yield* fileSystem.copy(source, staging);
  yield* fileSystem.writeFileString(environment.path.join(staging, STAMP_FILE), `${wanted}\n`);
  if (yield* exists(target)) yield* fileSystem.rename(target, previous);
  yield* fileSystem.rename(staging, target);
  yield* fileSystem.remove(previous, { recursive: true, force: true });
  yield* Effect.logInfo("Chrome extension folder updated", { folder: target });
  return target;
}).pipe(syncLock.withPermits(1), Effect.withSpan("desktop.chromeExtension.sync"));
