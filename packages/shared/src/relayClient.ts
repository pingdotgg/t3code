// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.remove cannot remove an empty directory nonrecursively.
import * as NodeFSP from "node:fs/promises";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import type {
  RelayClientInstallProgressEvent,
  RelayClientInstallProgressStage,
} from "@t3tools/contracts/relayClient";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import { resolveEntryType } from "./directoryEntries.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { isWindowsRenameLock } from "./atomicWrite.ts";
import * as HostProcess from "./HostProcess.ts";

export const CLOUDFLARED_VERSION = "2026.12.2";
// Minimum for --output support and the eMudhra fix, which 2026.10.2 macOS builds lack.
export const CLOUDFLARED_MIN_VERSION = "2026.10.3";
const CLOUDFLARED_PATH_ENV_NAME = "T3CODE_CLOUDFLARED_PATH";

const CLOUDFLARED_DOWNLOAD_TIMEOUT = "10 minutes";

export type RelayClientExecutableSource = "override" | "managed" | "path";

export type RelayClientStatus =
  | {
      readonly status: "available";
      readonly executablePath: string;
      readonly source: RelayClientExecutableSource;
      readonly version: string;
    }
  | {
      readonly status: "missing";
      readonly version: string;
    }
  | {
      readonly status: "unsupported";
      readonly platform: NodeJS.Platform;
      readonly arch: string;
      readonly version: string;
    };

export type AvailableRelayClient = Extract<RelayClientStatus, { readonly status: "available" }>;

class RelayClientLockRemoveError extends Schema.TaggedError<RelayClientLockRemoveError>()(
  "RelayClientLockRemoveError",
  { lockPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not remove the relay client lock ${this.lockPath}.`;
  }
}

export class RelayClientInstallError extends Schema.TaggedError<RelayClientInstallError>()(
  "RelayClientInstallError",
  {
    reason: Schema.Literals([
      "download_failed",
      "invalid_checksum",
      "install_locked",
      "managed_by_policy",
      "override_missing",
      "unsupported_platform",
      "validation_failed",
      "write_failed",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isRelayClientInstallError = Schema.is(RelayClientInstallError);

class CloudflaredCommandError extends Schema.TaggedError<CloudflaredCommandError>()(
  "CloudflaredCommandError",
  {
    command: Schema.String,
    exitCode: Schema.Number,
  },
) {}

export interface CloudflaredReleaseAsset {
  readonly url: string;
  readonly sha256: string;
  readonly archive: "binary" | "tgz";
}

const CLOUDFLARED_RELEASE_ASSETS: Readonly<
  Partial<Record<`${NodeJS.Platform}-${string}`, CloudflaredReleaseAsset>>
> = {
  "darwin-arm64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-darwin-arm64.tgz",
    sha256: "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3",
    archive: "tgz",
  },
  "darwin-x64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-darwin-amd64.tgz",
    sha256: "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97",
    archive: "tgz",
  },
  "linux-arm64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-arm64",
    sha256: "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947",
    archive: "binary",
  },
  "linux-x64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64",
    sha256: "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
    archive: "binary",
  },
  "win32-x64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-windows-amd64.exe",
    sha256: "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264",
    archive: "binary",
  },
  // Cloudflare publishes no Windows ARM64 build; Windows 11 on ARM runs x64 under emulation.
  "win32-arm64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-windows-amd64.exe",
    sha256: "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264",
    archive: "binary",
  },
};

const INSTALL_LOCK_RETRY_COUNT = 100;
const INSTALL_LOCK_RETRY_DELAY = "100 millis";
// Legacy locks have no owner; allow both ten-minute download stages and the install tail.
const INSTALL_LOCK_LEGACY_STALE_MS = 30 * 60 * 1_000;
const VERSION_PROBE_TIMEOUT = "10 seconds";
// Antivirus scans can hold the first launch of a freshly downloaded binary for 20-30 s.
const INSTALL_VALIDATION_TIMEOUT = "2 minutes";

const ACTIVATE_RETRY_COUNT = 40;
const ACTIVATE_RETRY_DELAY = "250 millis";
const REPLACED_LAUNCH_SUFFIX = ".old";

const trimmedString = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Config.map(
      Option.flatMap((value) => {
        const trimmed = value.trim();
        return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
      }),
    ),
  );

const CloudflaredConfig = Config.all({
  executableOverride: trimmedString(CLOUDFLARED_PATH_ENV_NAME),
});

export interface CloudflaredRelayClientOptions {
  readonly baseDir: string;
  readonly releaseAsset?: CloudflaredReleaseAsset;
}

export interface RelayClientShape {
  readonly resolve: Effect.Effect<RelayClientStatus>;
  readonly install: Effect.Effect<AvailableRelayClient, RelayClientInstallError>;
  readonly installWithProgress: (
    report: (event: RelayClientInstallProgressEvent) => Effect.Effect<void>,
  ) => Effect.Effect<AvailableRelayClient, RelayClientInstallError>;
  /** The path to start the client from. On Windows it stays the same across managed releases. */
  readonly launchPath: (client: AvailableRelayClient) => Effect.Effect<string>;
  /** Removes managed releases older than the pin, except the newest one. Call once the pin has connected. */
  readonly pruneManagedVersions: Effect.Effect<void>;
}

export function isPinnedManagedRelayClient(client: AvailableRelayClient): boolean {
  return client.source === "managed" && client.version === CLOUDFLARED_VERSION;
}

export class RelayClient extends Context.Service<RelayClient, RelayClientShape>()(
  "@t3tools/shared/relayClient",
) {}

function executableFileName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "cloudflared.exe" : "cloudflared";
}

function resolveReleaseAsset(
  platform: NodeJS.Platform,
  arch: string,
): CloudflaredReleaseAsset | null {
  return CLOUDFLARED_RELEASE_ASSETS[`${platform}-${arch}`] ?? null;
}

const VERSION_PATTERN = /\b(\d{4})\.(\d{1,2})\.(\d+)\b/u;
const MANAGED_VERSION_PATTERN = /^\d{4}\.\d{1,2}\.\d+$/u;

function parseVersion(value: string): readonly [number, number, number] | null {
  const match = VERSION_PATTERN.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareCloudflaredVersions(left: string, right: string): number {
  const a = parseVersion(left) ?? [0, 0, 0];
  const b = parseVersion(right) ?? [0, 0, 0];
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function parseCloudflaredVersionOutput(output: string): string | null {
  const version = parseVersion(output);
  return version ? version.join(".") : null;
}

class VersionProbeKey extends Data.Class<{
  readonly executablePath: string;
  readonly size: number;
  readonly mtimeMillis: number;
}> {}

function isLockContention(error: PlatformError.PlatformError): boolean {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return (
    error.reason._tag === "AlreadyExists" ||
    error.reason._tag === "BadResource" ||
    code === "ENOTEMPTY" ||
    isWindowsRenameLock(error)
  );
}

function parseLockOwnerPid(owner: string): number | null {
  const separator = owner.indexOf("-");
  if (separator <= 0) return null;
  const pid = Number(owner.slice(0, separator));
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { readonly code?: unknown }).code !== "ESRCH";
  }
}

const wrapInstallFailure =
  (
    reason: RelayClientInstallError["reason"],
    message: string,
  ): (<E, R>(
    effect: Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, RelayClientInstallError, R>) =>
  (effect) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new RelayClientInstallError({
            reason,
            message,
            cause,
          }),
      ),
    );

export const makeCloudflaredRelayClient = Effect.fn("cloudflared.make")(function* (
  options: CloudflaredRelayClientOptions,
): Effect.fn.Return<
  RelayClientShape,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | Digest.Digest
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
> {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const installSemaphore = yield* Semaphore.make(1);
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const releaseAsset = options.releaseAsset ?? resolveReleaseAsset(platform, arch);
  const loadCloudflaredConfig = Effect.suspend(() => CloudflaredConfig).pipe(Effect.orDie);
  const managedRoot = path.join(options.baseDir, "tools", "cloudflared");
  const managedPathFor = (version: string) =>
    path.join(managedRoot, version, `${platform}-${arch}`, executableFileName(platform));
  const managedPath = managedPathFor(CLOUDFLARED_VERSION);
  const windowsLaunchPath = path.join(
    managedRoot,
    `${platform}-${arch}`,
    executableFileName(platform),
  );

  const isExecutableFile = Effect.fn("cloudflared.isExecutableFile")(function* (
    executablePath: string,
  ) {
    const info = yield* fileSystem.stat(executablePath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return false;
    return platform === "win32" || (info.value.mode & 0o111) !== 0;
  });

  const runVersionProbe = Effect.fn("cloudflared.runVersionProbe")(function* (
    executablePath: string,
    timeout: Duration.Input,
  ) {
    return yield* spawner
      .string(
        ChildProcess.make(executablePath, ["version"], {
          stdin: "ignore",
          stderr: "ignore",
          // cloudflared exits at startup when GODEBUG names a setting its Go version has removed.
          // Empty rather than absent: on Windows it also replaces any other spelling of the name.
          env: { GODEBUG: "" },
          extendEnv: true,
        }),
      )
      .pipe(
        Effect.map(parseCloudflaredVersionOutput),
        Effect.timeoutOption(timeout),
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
      );
  });

  // Cache successful version probes per file revision; do not let transient failures hide valid binaries.
  const versionCache = yield* Cache.makeWith(
    (key: VersionProbeKey) => runVersionProbe(key.executablePath, VERSION_PROBE_TIMEOUT),
    {
      capacity: 16,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? Duration.infinity : Duration.zero,
    },
  );
  const probeVersion = Effect.fn("cloudflared.probeVersion")(function* (executablePath: string) {
    const info = yield* fileSystem.stat(executablePath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return null;
    if (platform !== "win32" && (info.value.mode & 0o111) === 0) return null;
    return yield* Cache.get(
      versionCache,
      new VersionProbeKey({
        executablePath,
        size: Number(info.value.size),
        mtimeMillis: Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0,
      }),
    );
  });

  const compatibleCandidate = Effect.fn("cloudflared.compatibleCandidate")(function* (
    executablePath: string,
    source: RelayClientExecutableSource,
    expectedVersion?: string,
  ) {
    const version = yield* probeVersion(executablePath);
    if (version === null || compareCloudflaredVersions(version, CLOUDFLARED_MIN_VERSION) < 0) {
      return null;
    }
    if (expectedVersion !== undefined && version !== expectedVersion) {
      yield* Effect.logWarning("Ignoring a managed relay client that reports another version", {
        executablePath,
        expectedVersion,
        version,
      });
      return null;
    }
    return { status: "available", executablePath, source, version } satisfies AvailableRelayClient;
  });

  // Newer managed folders may belong to another server; never use or prune them.
  const olderManagedVersions = Effect.gen(function* () {
    const entries = yield* fileSystem
      .readDirectoryEntries(managedRoot)
      .pipe(Effect.orElseSucceed(() => []));
    const candidates = entries.filter(
      ({ name }) =>
        MANAGED_VERSION_PATTERN.test(name) &&
        compareCloudflaredVersions(name, CLOUDFLARED_VERSION) < 0,
    );
    const directories = yield* Effect.filter(candidates, ({ name, type }) =>
      resolveEntryType(fileSystem, path.join(managedRoot, name), type).pipe(
        Effect.map((kind) => kind === "Directory"),
        Effect.orElseSucceed(() => false),
      ),
    );
    return directories
      .map(({ name }) => name)
      .sort((left, right) => compareCloudflaredVersions(right, left));
  });

  const resolvePathExecutable = Effect.gen(function* () {
    // Read hydrated PATH directly; ConfigProvider may have cached it before fixPath.
    const rawPathValue = (yield* HostProcess.Environment).PATH;
    // POSIX keeps the raw value, so trimming never turns " :/bin" into an empty entry.
    const pathValue = platform === "win32" ? rawPathValue?.trim() : rawPathValue;
    if (!pathValue) return null;
    const delimiter = platform === "win32" ? ";" : ":";
    const cwd = yield* HostProcess.WorkingDirectory;
    for (const directory of pathValue.split(delimiter)) {
      // POSIX shells search the working directory for an empty entry. Resolve it now: the
      // connector may be launched from elsewhere.
      const workingDirectoryEntry = directory === "" && platform !== "win32";
      const entry = platform === "win32" ? directory.trim().replace(/^"|"$/gu, "") : directory;
      if (entry.length === 0 && !workingDirectoryEntry) continue;
      const candidate = workingDirectoryEntry
        ? path.resolve(cwd, executableFileName(platform))
        : path.join(entry, executableFileName(platform));
      if (!(yield* isExecutableFile(candidate))) continue;
      const available = yield* compatibleCandidate(candidate, "path");
      if (available) return available;
      yield* Effect.logWarning("Skipping an incompatible relay client on PATH", {
        executablePath: candidate,
        minimumVersion: CLOUDFLARED_MIN_VERSION,
      });
    }
    return null;
  });

  const missingStatus: RelayClientStatus = { status: "missing", version: CLOUDFLARED_VERSION };
  const unsupportedStatus: RelayClientStatus = {
    status: "unsupported",
    platform,
    arch,
    version: CLOUDFLARED_VERSION,
  };
  const resolve: RelayClientShape["resolve"] = Effect.gen(function* () {
    const config = yield* loadCloudflaredConfig;
    if (Option.isSome(config.executableOverride)) {
      const override = yield* compatibleCandidate(config.executableOverride.value, "override");
      if (override) return override;
      yield* Effect.logWarning(
        `${CLOUDFLARED_PATH_ENV_NAME} must point to cloudflared ${CLOUDFLARED_MIN_VERSION} or newer`,
        { executablePath: config.executableOverride.value },
      );
      return missingStatus;
    }
    const pinned = yield* compatibleCandidate(managedPath, "managed");
    if (pinned) return pinned;
    for (const version of yield* olderManagedVersions) {
      const older = yield* compatibleCandidate(managedPathFor(version), "managed");
      if (older) return older;
    }
    const pathExecutable = yield* resolvePathExecutable;
    if (pathExecutable) return pathExecutable;
    return releaseAsset ? missingStatus : unsupportedStatus;
  }).pipe(Effect.withSpan("cloudflared.resolve"));

  const pruneManagedVersions: RelayClientShape["pruneManagedVersions"] = Effect.gen(function* () {
    // Retain the newest older release for rollback or older servers that cannot redownload it.
    for (const version of (yield* olderManagedVersions).slice(1)) {
      // Windows cannot delete another server's running connector; retry next prune.
      yield* fileSystem.remove(path.join(managedRoot, version), { recursive: true }).pipe(
        Effect.tap(() => Effect.logInfo("Removed an older managed relay client", { version })),
        Effect.catch((cause) =>
          Effect.logDebug("Could not remove an older managed relay client", { version, cause }),
        ),
      );
    }
    if (platform !== "win32") return;
    const launchDirectory = path.dirname(windowsLaunchPath);
    const names = yield* fileSystem
      .readDirectory(launchDirectory)
      .pipe(Effect.orElseSucceed(() => []));
    for (const name of names.filter((name) => name.endsWith(REPLACED_LAUNCH_SUFFIX))) {
      yield* fileSystem.remove(path.join(launchDirectory, name)).pipe(Effect.ignore);
    }
  }).pipe(Effect.withSpan("cloudflared.pruneManagedVersions"));

  // Node can finish an in-flight rename after interruption. Wait for each attempt before
  // releasing the install scope, while keeping Windows retry delays interruptible.
  const renameWhenUnlocked = (from: string, to: string) =>
    fileSystem.rename(from, to).pipe(
      Effect.uninterruptible,
      Effect.retry({
        times: ACTIVATE_RETRY_COUNT,
        schedule: Schedule.spaced(ACTIVATE_RETRY_DELAY),
        while: (error) => platform === "win32" && isWindowsRenameLock(error),
      }),
    );

  const refreshWindowsLaunchPath = Effect.fn("cloudflared.refreshWindowsLaunchPath")(function* (
    source: string,
  ) {
    // Windows keeps the modification time when it copies a file.
    const wanted = yield* fileSystem.stat(source);
    const current = yield* fileSystem.stat(windowsLaunchPath).pipe(Effect.option);
    if (
      Option.isSome(current) &&
      current.value.size === wanted.size &&
      Option.getOrUndefined(current.value.mtime)?.getTime() ===
        Option.getOrUndefined(wanted.mtime)?.getTime()
    ) {
      return;
    }
    yield* fileSystem.makeDirectory(path.dirname(windowsLaunchPath), { recursive: true });
    const id = yield* random.uuidV4();
    const stagedPath = `${windowsLaunchPath}.${id}.tmp`;
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(stagedPath, { force: true }).pipe(Effect.ignore),
    );
    yield* fileSystem.copyFile(source, stagedPath).pipe(Effect.uninterruptible);
    if (Option.isSome(current)) {
      // Windows refuses to overwrite a running executable but lets it be renamed.
      yield* renameWhenUnlocked(
        windowsLaunchPath,
        `${windowsLaunchPath}.${id}${REPLACED_LAUNCH_SUFFIX}`,
      );
    }
    yield* renameWhenUnlocked(stagedPath, windowsLaunchPath);
  }, Effect.scoped);

  // Windows Firewall remembers its answer per program path, so a path that names the version
  // would prompt again after every update.
  const launchPath: RelayClientShape["launchPath"] = (client) =>
    platform !== "win32" || client.source !== "managed"
      ? Effect.succeed(client.executablePath)
      : refreshWindowsLaunchPath(client.executablePath).pipe(
          Effect.as(windowsLaunchPath),
          Effect.catch((cause) =>
            Effect.logWarning("Could not refresh the relay client launch path", { cause }).pipe(
              Effect.as(client.executablePath),
            ),
          ),
        );

  const runCommand = Effect.fn("cloudflared.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        shell: false,
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
    const exitCode = Number(yield* child.exitCode);
    if (exitCode !== 0) {
      return yield* new CloudflaredCommandError({ command, exitCode });
    }
  });

  const downloadAsset = Effect.fn("cloudflared.downloadAsset")(function* (
    asset: CloudflaredReleaseAsset,
    report: (stage: RelayClientInstallProgressStage) => Effect.Effect<void>,
  ) {
    yield* report("downloading");
    const response = yield* httpClient.execute(HttpClientRequest.get(asset.url)).pipe(
      Effect.timeout(CLOUDFLARED_DOWNLOAD_TIMEOUT),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError(
        (cause) =>
          new RelayClientInstallError({
            reason: "download_failed",
            message: "Could not download the relay client.",
            cause,
          }),
      ),
    );
    const bytes = new Uint8Array(
      yield* response.arrayBuffer.pipe(
        Effect.timeout(CLOUDFLARED_DOWNLOAD_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new RelayClientInstallError({
              reason: "download_failed",
              message: "Could not read the downloaded relay client binary.",
              cause,
            }),
        ),
      ),
    );
    yield* report("verifying");
    const checksum = yield* digest.digest(Digest.sha256, bytes).pipe(
      Effect.mapError(
        (cause) =>
          new RelayClientInstallError({
            reason: "validation_failed",
            message: "Could not verify the downloaded relay client checksum.",
            cause,
          }),
      ),
    );
    if (Hex.encode(checksum) !== asset.sha256) {
      return yield* new RelayClientInstallError({
        reason: "invalid_checksum",
        message: "Downloaded relay client checksum did not match the pinned release.",
      });
    }
    return bytes;
  });

  const removeEmptyLock = (lockPath: string) =>
    Effect.tryPromise({
      try: () => NodeFSP.rmdir(lockPath),
      catch: (cause) => new RelayClientLockRemoveError({ lockPath, cause }),
    }).pipe(Effect.ignore);

  const releaseOwnedLock = Effect.fn("cloudflared.releaseOwnedLock")(function* (
    lockPath: string,
    owner: string,
  ) {
    yield* fileSystem.remove(path.join(lockPath, owner), { force: true }).pipe(Effect.ignore);
    // A replacement contains a different owner entry, so rmdir cannot remove it.
    yield* removeEmptyLock(lockPath);
  });

  const acquireInstallLock = Effect.fn("cloudflared.acquireInstallLock")(function* (
    lockPath: string,
  ) {
    const owner = `${process.pid}-${yield* random.uuidV4()}`;
    const candidate = yield* Effect.acquireRelease(
      fileSystem.makeTempDirectory({ directory: path.dirname(lockPath), prefix: ".lock-" }),
      (directory) =>
        fileSystem.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    yield* fileSystem.writeFileString(path.join(candidate, owner), "");
    for (let attempt = 0; attempt < INSTALL_LOCK_RETRY_COUNT; attempt += 1) {
      const acquired = yield* Effect.acquireRelease(
        // Publish a populated directory atomically, with no ownerless acquisition window.
        fileSystem.rename(candidate, lockPath),
        () => releaseOwnedLock(lockPath, owner),
      ).pipe(
        Effect.as(true),
        Effect.catchIf(isLockContention, () => Effect.succeed(false)),
      );
      if (acquired) return;

      const lockInfo = yield* fileSystem.stat(lockPath).pipe(Effect.option);
      if (Option.isNone(lockInfo)) continue;
      if (lockInfo.value.type === "Directory") {
        const owners = yield* fileSystem
          .readDirectory(lockPath)
          .pipe(Effect.orElseSucceed(() => []));
        let recovered = owners.length === 0;
        for (const entry of owners) {
          const pid = parseLockOwnerPid(entry);
          if (pid !== null && !processIsAlive(pid)) {
            yield* releaseOwnedLock(lockPath, entry);
            recovered = true;
          }
        }
        if (recovered) {
          yield* removeEmptyLock(lockPath);
          continue;
        }
      } else {
        const now = yield* Clock.currentTimeMillis;
        const mtime = lockInfo.value.mtime;
        if (Option.isSome(mtime) && now - mtime.value.getTime() > INSTALL_LOCK_LEGACY_STALE_MS) {
          // Nonrecursive removal also refuses a populated directory that replaced this file.
          yield* fileSystem.remove(lockPath, { force: true }).pipe(Effect.ignore);
          continue;
        }
      }
      yield* Effect.sleep(INSTALL_LOCK_RETRY_DELAY);
    }
    return yield* new RelayClientInstallError({
      reason: "install_locked",
      message: "Another relay client installation is still in progress.",
    });
  });

  const installUnlocked = Effect.fn("cloudflared.installUnlocked")(function* (
    report: (stage: RelayClientInstallProgressStage) => Effect.Effect<void>,
  ) {
    yield* report("checking");
    const config = yield* loadCloudflaredConfig;
    if (Option.isSome(config.executableOverride)) {
      const override = yield* compatibleCandidate(config.executableOverride.value, "override");
      if (override) return override;
      return yield* new RelayClientInstallError({
        reason: "override_missing",
        message: `${CLOUDFLARED_PATH_ENV_NAME} must point to cloudflared ${CLOUDFLARED_MIN_VERSION} or newer.`,
      });
    }
    const existing = yield* compatibleCandidate(managedPath, "managed", CLOUDFLARED_VERSION);
    if (existing) return existing;
    if (!releaseAsset) {
      return yield* new RelayClientInstallError({
        reason: "unsupported_platform",
        message: `T3 Code does not provide a managed relay client binary for ${platform}-${arch}.`,
      });
    }

    const managedDirectory = path.dirname(managedPath);
    const lockPath = `${managedPath}.lock`;
    yield* fileSystem
      .makeDirectory(managedDirectory, { recursive: true })
      .pipe(
        wrapInstallFailure("write_failed", "Could not create the relay client tool directory."),
      );
    yield* report("waiting_for_lock");
    yield* acquireInstallLock(lockPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new RelayClientInstallError({
              reason: "write_failed",
              message: "Could not acquire the relay client installation lock.",
              cause,
            }),
          ),
      }),
    );
    return yield* Effect.gen(function* () {
      const afterLock = yield* compatibleCandidate(managedPath, "managed", CLOUDFLARED_VERSION);
      if (afterLock) return afterLock;

      const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(
        tempDirectory,
        releaseAsset.archive === "tgz" ? "cloudflared.tgz" : executableFileName(platform),
      );
      const download = yield* downloadAsset(releaseAsset, report);
      yield* report("installing");
      yield* fileSystem
        .writeFile(archivePath, download)
        .pipe(wrapInstallFailure("write_failed", "Could not write the relay client download."));

      const executablePath = path.join(tempDirectory, executableFileName(platform));
      if (releaseAsset.archive === "tgz") {
        yield* runCommand("tar", ["-xzf", archivePath, "-C", tempDirectory]).pipe(
          wrapInstallFailure("write_failed", "Could not extract the relay client."),
        );
      }
      if (platform !== "win32") {
        yield* fileSystem
          .chmod(executablePath, 0o755)
          .pipe(wrapInstallFailure("write_failed", "Could not make the relay client executable."));
      }
      yield* report("validating");
      // Verify the pin so mislabeled assets cannot cause repeated redownloads.
      const installedVersion = yield* runVersionProbe(executablePath, INSTALL_VALIDATION_TIMEOUT);
      if (installedVersion !== CLOUDFLARED_VERSION) {
        return yield* new RelayClientInstallError({
          reason: "validation_failed",
          message:
            installedVersion === null
              ? "The downloaded relay client binary did not run."
              : `The downloaded relay client reports version ${installedVersion}, not ${CLOUDFLARED_VERSION}.`,
        });
      }

      const stagedPath = `${managedPath}.${yield* random.uuidV4()}.tmp`;
      yield* report("activating");
      yield* Effect.addFinalizer(() =>
        fileSystem.remove(stagedPath, { force: true }).pipe(Effect.ignore),
      );
      yield* renameWhenUnlocked(executablePath, stagedPath).pipe(
        wrapInstallFailure("write_failed", "Could not stage the relay client."),
      );
      yield* renameWhenUnlocked(stagedPath, managedPath).pipe(
        wrapInstallFailure("write_failed", "Could not activate the relay client."),
      );
      return {
        status: "available",
        executablePath: managedPath,
        source: "managed",
        version: CLOUDFLARED_VERSION,
      } satisfies AvailableRelayClient;
    }).pipe(
      Effect.scoped,
      Effect.catchIf(
        (cause) => !isRelayClientInstallError(cause),
        (cause) =>
          Effect.fail(
            new RelayClientInstallError({
              reason: "write_failed",
              message: "Could not install the relay client.",
              cause,
            }),
          ),
      ),
    );
  });
  const installWithProgress: RelayClientShape["installWithProgress"] = (report) =>
    installSemaphore.withPermit(
      installUnlocked((stage) =>
        report({
          type: "progress",
          stage,
        }),
      ).pipe(Effect.scoped),
    );
  const install = installWithProgress(() => Effect.void);

  return RelayClient.of({
    resolve,
    install,
    installWithProgress,
    launchPath,
    pruneManagedVersions,
  });
});

export const layerCloudflared = (options: CloudflaredRelayClientOptions) =>
  Layer.effect(RelayClient, makeCloudflaredRelayClient(options));
