// oxlint-disable effecttsgo/node-builtin-import -- Synchronous sha256 and recursive profile copy keep pre-ready userData resolution off the event loop.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";

export const PACKAGED_DEFAULT_PROFILE_NAME = "t3code-v2";
export const V1_LOCAL_STORAGE_MARKER = "v1-local-storage-imported";
export const V2_LOCAL_STORAGE_MIGRATION_MARKER = "import-v2-local-storage";

const ACTIVE_INSTANCES_DIR_NAME = "t3code-v2-instances";
const PACKAGED_PROFILE_HASH_LENGTH = 20;
const PACKAGED_PROFILE_SEGMENT_MAX_LENGTH = 16;
const PACKAGED_CUSTOM_PROFILE_PATTERN = /^t3code-v2-(?:[a-z0-9-]+-)?[0-9a-f]{20}$/;

const PRIOR_DESKTOP_STATE_MARKERS: ReadonlyArray<ReadonlyArray<string>> = [
  ["desktop-settings.json"],
  ["client-settings.json"],
  ["saved-environments.json"],
  ["clerk"],
  ["logs", "desktop.trace.ndjson"],
  ["logs", "server-child.log"],
];

const GPU_CACHE_DIRECTORIES = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

const MIGRATED_PROFILE_ENTRIES = [
  "Local State",
  "Preferences",
  "Local Storage",
  "IndexedDB",
  "Partitions",
  "Network",
  "Cookies",
  "Cookies-journal",
  "Session Storage",
  "WebStorage",
  "SharedStorage",
  V1_LOCAL_STORAGE_MARKER,
] as const;

const MIGRATION_SKIP_NAMES: ReadonlySet<string> = new Set([
  "LOCK",
  "lockfile",
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "Cache",
  "Code Cache",
  "Service Worker",
  "Crashpad",
  "blob_storage",
  "Dictionaries",
  ...GPU_CACHE_DIRECTORIES,
]);

const ActivePackagedInstanceSchema = Schema.Struct({
  pid: Schema.Int,
  userDataPath: Schema.String,
  updatedAt: Schema.Finite,
});

export type ActivePackagedInstance = typeof ActivePackagedInstanceSchema.Type;

const ActivePackagedInstanceJson = Schema.fromJsonString(ActivePackagedInstanceSchema);
const decodeActivePackagedInstance = Schema.decodeUnknownOption(ActivePackagedInstanceJson);
const encodeActivePackagedInstance = Schema.encodeEffect(ActivePackagedInstanceJson);

const normalizeProfilePath = (value: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? value.toLowerCase() : value;

const defaultIsProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const isPackagedUserDataProfilePath = (
  appDataDirectory: string,
  candidatePath: string,
  path: Path.Path,
  platform: NodeJS.Platform,
): boolean => {
  const resolvedAppData = path.resolve(appDataDirectory);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    normalizeProfilePath(path.dirname(resolvedCandidate), platform) !==
    normalizeProfilePath(resolvedAppData, platform)
  ) {
    return false;
  }
  const name = path.basename(resolvedCandidate);
  return name === PACKAGED_DEFAULT_PROFILE_NAME || PACKAGED_CUSTOM_PROFILE_PATTERN.test(name);
};

const readPosixSingletonLockPid = Effect.fn("desktop.userData.readPosixSingletonLockPid")(
  function* (userDataPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = yield* fs.readLink(path.join(userDataPath, "SingletonLock")).pipe(Effect.option);
    if (Option.isNone(target)) return null;
    const match = /-(\d+)$/.exec(target.value);
    if (!match) return null;
    const pid = Number(match[1]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  },
);

export const recordActivePackagedInstance = Effect.fn(
  "desktop.userData.recordActivePackagedInstance",
)(
  function* (input: {
    readonly appDataDirectory: string;
    readonly userDataPath: string;
    readonly platform: NodeJS.Platform;
    readonly pid?: number | undefined;
    readonly updatedAt?: number | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pid = input.pid ?? process.pid;
    if (!Number.isInteger(pid) || pid <= 0) return;
    const resolvedUserDataPath = path.resolve(input.userDataPath);
    if (
      !isPackagedUserDataProfilePath(
        input.appDataDirectory,
        resolvedUserDataPath,
        path,
        input.platform,
      )
    ) {
      return;
    }
    const instancesDir = path.join(input.appDataDirectory, ACTIVE_INSTANCES_DIR_NAME);
    const targetPath = path.join(instancesDir, `${pid}.json`);
    const stagingPath = path.join(instancesDir, `${pid}.tmp`);
    const payload = yield* encodeActivePackagedInstance({
      pid,
      userDataPath: resolvedUserDataPath,
      updatedAt: input.updatedAt ?? (yield* Clock.currentTimeMillis),
    });
    yield* fs.makeDirectory(instancesDir, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(stagingPath, payload);
    yield* fs
      .rename(stagingPath, targetPath)
      .pipe(Effect.onError(() => fs.remove(stagingPath, { force: true }).pipe(Effect.ignore)));
  },
  (effect) => effect.pipe(Effect.ignoreCause),
);

export const removeActivePackagedInstance = Effect.fn(
  "desktop.userData.removeActivePackagedInstance",
)(
  function* (input: { readonly appDataDirectory: string; readonly pid?: number | undefined }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pid = input.pid ?? process.pid;
    if (!Number.isInteger(pid) || pid <= 0) return;
    const targetPath = path.join(input.appDataDirectory, ACTIVE_INSTANCES_DIR_NAME, `${pid}.json`);
    yield* fs.remove(targetPath, { force: true });
  },
  (effect) => effect.pipe(Effect.ignoreCause),
);

export const listActivePackagedInstances = Effect.fn(
  "desktop.userData.listActivePackagedInstances",
)(
  function* (input: {
    readonly appDataDirectory: string;
    readonly platform: NodeJS.Platform;
    readonly currentPid?: number | undefined;
    readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const currentPid = input.currentPid ?? process.pid;
    const isAlive = input.isPidAlive ?? defaultIsProcessAlive;
    const instancesDir = path.join(input.appDataDirectory, ACTIVE_INSTANCES_DIR_NAME);
    const entries = yield* fs.readDirectory(instancesDir).pipe(Effect.orElseSucceed(() => []));
    const active: Array<ActivePackagedInstance> = [];
    for (const entry of entries) {
      const match = /^(\d+)\.json$/.exec(entry);
      if (!match) continue;
      const expectedPid = Number(match[1]);
      if (!Number.isInteger(expectedPid) || expectedPid <= 0 || expectedPid === currentPid) {
        continue;
      }
      const entryPath = path.join(instancesDir, entry);
      const raw = yield* fs.readFileString(entryPath).pipe(Effect.option);
      if (Option.isNone(raw)) continue;
      const decoded = decodeActivePackagedInstance(raw.value);
      if (
        Option.isNone(decoded) ||
        decoded.value.pid !== expectedPid ||
        !isPackagedUserDataProfilePath(
          input.appDataDirectory,
          decoded.value.userDataPath,
          path,
          input.platform,
        )
      ) {
        yield* fs.remove(entryPath, { force: true }).pipe(Effect.ignore);
        continue;
      }
      if (!isAlive(decoded.value.pid)) {
        yield* fs.remove(entryPath, { force: true }).pipe(Effect.ignore);
        continue;
      }
      if (input.platform !== "win32") {
        const lockPid = yield* readPosixSingletonLockPid(decoded.value.userDataPath);
        if (lockPid !== decoded.value.pid) {
          yield* fs.remove(entryPath, { force: true }).pipe(Effect.ignore);
          continue;
        }
      }
      active.push({
        pid: decoded.value.pid,
        userDataPath: path.resolve(decoded.value.userDataPath),
        updatedAt: decoded.value.updatedAt,
      });
    }
    return active.toSorted(
      (left, right) => right.updatedAt - left.updatedAt || right.pid - left.pid,
    );
  },
  (effect) =>
    effect.pipe(Effect.catchCause(() => Effect.succeed([] as Array<ActivePackagedInstance>))),
);

export class DesktopUserDataInitializationError extends Schema.TaggedError<DesktopUserDataInitializationError>()(
  "DesktopUserDataInitializationError",
  {
    operation: Schema.Literals(["inspect", "read", "create-directory", "write"]),
    resourcePath: Schema.String,
    category: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not initialize Electron user data during ${this.operation} at ${this.resourcePath} (${this.category}).`;
  }

  static fromFileSystem(
    cause: PlatformError.PlatformError,
    operation: DesktopUserDataInitializationError["operation"],
    resourcePath: string,
  ) {
    return new DesktopUserDataInitializationError({
      operation,
      resourcePath,
      category: cause.reason._tag,
      cause,
    });
  }
}

const copyProfileSubtreeSync = (
  sourcePath: string,
  targetPath: string,
  joinPath: (...segments: ReadonlyArray<string>) => string,
): boolean => {
  const info = NodeFS.lstatSync(sourcePath);
  if (info.isFile()) {
    NodeFS.copyFileSync(sourcePath, targetPath);
    return true;
  }
  if (!info.isDirectory()) return false;
  NodeFS.mkdirSync(targetPath, { recursive: true });
  for (const name of NodeFS.readdirSync(sourcePath)) {
    if (MIGRATION_SKIP_NAMES.has(name)) continue;
    copyProfileSubtreeSync(joinPath(sourcePath, name), joinPath(targetPath, name), joinPath);
  }
  return true;
};

export const resolveUserDataPath = Effect.fn("desktop.userData.resolveUserDataPath")(
  function* (input: {
    readonly appDataDirectory: string;
    readonly userDataDirectoryOverride?: string | undefined;
    readonly homeDirectory?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly stateDir?: string | undefined;
    readonly isDevelopment: boolean;
    readonly platform: NodeJS.Platform;
    readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (input.isDevelopment && input.userDataDirectoryOverride !== undefined) {
      return path.resolve(input.userDataDirectoryOverride);
    }
    const names = input.isDevelopment
      ? { current: "t3code-dev", legacy: "T3 Code (Dev)" }
      : { current: PACKAGED_DEFAULT_PROFILE_NAME, legacy: "T3 Code (Alpha)" };
    const defaultPath = path.join(input.appDataDirectory, names.current);
    let destinationPath = defaultPath;
    const legacyPath = path.join(input.appDataDirectory, names.legacy);
    const inspect = (resourcePath: string) =>
      fs
        .exists(resourcePath)
        .pipe(
          Effect.mapError((cause) =>
            DesktopUserDataInitializationError.fromFileSystem(cause, "inspect", resourcePath),
          ),
        );
    if (input.isDevelopment) {
      return (yield* inspect(legacyPath)) ? legacyPath : destinationPath;
    }
    const normalize = (p: string) => normalizeProfilePath(p, input.platform);
    const base = input.homeDirectory && input.baseDir ? path.resolve(input.baseDir) : undefined;
    const key = base && normalize(base);
    if (key && input.homeDirectory && key !== normalize(path.resolve(input.homeDirectory, ".t3"))) {
      const hash = NodeCrypto.createHash("sha256")
        .update(key)
        .digest("hex")
        .slice(0, PACKAGED_PROFILE_HASH_LENGTH);
      const raw = path.basename(base).toLowerCase();
      const label = raw.replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "");
      const segment = label.slice(0, PACKAGED_PROFILE_SEGMENT_MAX_LENGTH).replace(/-+$/, "");
      const profile = segment ? `${names.current}-${segment}-${hash}` : `${names.current}-${hash}`;
      destinationPath = path.join(input.appDataDirectory, profile);
    }

    // Existing custom-home users stored renderer data in t3code-v2 before profile isolation.
    if (
      destinationPath !== defaultPath &&
      input.stateDir !== undefined &&
      !(yield* inspect(destinationPath)) &&
      (yield* inspect(defaultPath))
    ) {
      let hasPriorDesktopState = false;
      for (const segments of PRIOR_DESKTOP_STATE_MARKERS) {
        if (yield* inspect(path.join(input.stateDir, ...segments))) {
          hasPriorDesktopState = true;
          break;
        }
      }
      if (hasPriorDesktopState) {
        const isAlive = input.isPidAlive ?? defaultIsProcessAlive;
        let defaultProfileLocked = false;
        if (input.platform !== "win32") {
          const lockPid = yield* readPosixSingletonLockPid(defaultPath);
          if (lockPid !== null && isAlive(lockPid)) defaultProfileLocked = true;
        }
        if (!defaultProfileLocked) {
          const active = yield* listActivePackagedInstances({
            appDataDirectory: input.appDataDirectory,
            platform: input.platform,
            isPidAlive: isAlive,
          });
          const normalizedDefault = normalize(path.resolve(defaultPath));
          if (active.some((item) => normalize(item.userDataPath) === normalizedDefault)) {
            defaultProfileLocked = true;
          }
        }
        if (!defaultProfileLocked && input.platform === "win32") {
          for (const lockFile of [
            path.join(defaultPath, "lockfile"),
            path.join(defaultPath, "Local Storage", "leveldb", "LOCK"),
          ]) {
            if (!(yield* inspect(lockFile))) continue;
            defaultProfileLocked = yield* fs.readFileString(lockFile).pipe(
              Effect.as(false),
              Effect.catchIf(
                (error) => error.reason._tag === "Busy" || error.reason._tag === "PermissionDenied",
                () => Effect.succeed(true),
              ),
              Effect.orElseSucceed(() => false),
            );
            if (defaultProfileLocked) break;
          }
        }

        const markFallback = Effect.gen(function* () {
          const hasV2LocalStorage = yield* fs
            .exists(path.join(defaultPath, "Local Storage", "leveldb"))
            .pipe(Effect.orElseSucceed(() => false));
          const hasV1Marker = yield* fs
            .exists(path.join(defaultPath, V1_LOCAL_STORAGE_MARKER))
            .pipe(Effect.orElseSucceed(() => false));
          if (!hasV2LocalStorage && !hasV1Marker) return;
          yield* fs.makeDirectory(destinationPath, { recursive: true });
          const markerName = hasV2LocalStorage
            ? V2_LOCAL_STORAGE_MIGRATION_MARKER
            : V1_LOCAL_STORAGE_MARKER;
          yield* fs.writeFileString(path.join(destinationPath, markerName), "", { flag: "wx" });
        }).pipe(Effect.ignoreCause);

        if (defaultProfileLocked) {
          yield* markFallback;
        } else {
          const stagingPath = `${destinationPath}.migrating-${process.pid}`;
          const migrated = yield* Effect.gen(function* () {
            yield* fs.remove(stagingPath, { recursive: true, force: true });
            yield* fs.makeDirectory(stagingPath, { recursive: true });
            let copiedAny = false;
            for (const entry of MIGRATED_PROFILE_ENTRIES) {
              const source = path.join(defaultPath, entry);
              if (!(yield* fs.exists(source))) continue;
              if (
                yield* Effect.try({
                  try: () =>
                    copyProfileSubtreeSync(source, path.join(stagingPath, entry), path.join),
                  catch: (cause) =>
                    new DesktopUserDataInitializationError({
                      operation: "write",
                      resourcePath: source,
                      category: "CopyFailed",
                      cause,
                    }),
                })
              ) {
                copiedAny = true;
              }
            }
            if (!copiedAny) {
              yield* fs.remove(stagingPath, { recursive: true, force: true });
              return true;
            }
            const markerPath = path.join(stagingPath, V1_LOCAL_STORAGE_MARKER);
            if (!(yield* fs.exists(markerPath))) {
              const hasV2LocalStorage = yield* fs.exists(path.join(stagingPath, "Local Storage"));
              if (hasV2LocalStorage) {
                yield* fs.writeFileString(markerPath, "");
              }
            }
            yield* fs.rename(stagingPath, destinationPath);
            return true;
          }).pipe(
            Effect.catchCause(() =>
              fs
                .remove(stagingPath, { recursive: true, force: true })
                .pipe(Effect.ignoreCause, Effect.as(false)),
            ),
          );
          if (!migrated && !(yield* inspect(destinationPath))) {
            yield* markFallback;
          }
        }
      }
    }

    // Chromium databases require their own profile for each running version.
    if (input.platform !== "win32") return destinationPath;
    const destinationState = path.join(destinationPath, "Local State");
    if (yield* inspect(destinationState)) return destinationPath;
    const defaultState = path.join(defaultPath, "Local State");
    const legacyState = path.join(legacyPath, "Local State");
    const sourceState =
      defaultState !== destinationState && (yield* inspect(defaultState))
        ? defaultState
        : (yield* inspect(legacyState))
          ? legacyState
          : path.join(input.appDataDirectory, "t3code", "Local State");
    if (!(yield* inspect(sourceState))) return destinationPath;
    // Windows safeStorage keys live here. Copy only these preferences, never locked databases.
    const state = yield* fs
      .readFileString(sourceState)
      .pipe(
        Effect.mapError((cause) =>
          DesktopUserDataInitializationError.fromFileSystem(cause, "read", sourceState),
        ),
      );
    yield* fs
      .makeDirectory(destinationPath, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          DesktopUserDataInitializationError.fromFileSystem(
            cause,
            "create-directory",
            destinationPath,
          ),
        ),
      );
    yield* fs.writeFileString(destinationState, state, { flag: "wx" }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
      Effect.mapError((cause) =>
        DesktopUserDataInitializationError.fromFileSystem(cause, "write", destinationState),
      ),
    );
    return destinationPath;
  },
  (effect) => effect.pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true)),
);

// Keyed on Electron, not Chromium: Electron patches ship Chromium backports under the same Chrome version.
export const clearStaleGpuCaches = Effect.fn("desktop.userData.clearStaleGpuCaches")(
  function* (input: { readonly userDataPath: string; readonly electronVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const markerPath = path.join(input.userDataPath, "gpu-cache-electron-version");
    const cachedVersion = yield* fs.readFileString(markerPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (cachedVersion?.trim() === input.electronVersion) return;
    for (const name of GPU_CACHE_DIRECTORIES) {
      yield* fs.remove(path.join(input.userDataPath, name), { recursive: true, force: true });
    }
    yield* fs.makeDirectory(input.userDataPath, { recursive: true });
    yield* fs.writeFileString(markerPath, input.electronVersion);
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not clear stale GPU caches", {
          userDataPath: input.userDataPath,
          electronVersion: input.electronVersion,
          error: error.message,
        }),
      ),
    ),
);
