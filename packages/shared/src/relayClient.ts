// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.remove cannot remove an empty directory nonrecursively.
import * as NodeFSP from "node:fs/promises";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import type {
  RelayClientInstallProgressEvent,
  RelayClientInstallProgressStage,
} from "@t3tools/contracts";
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
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "./HostProcess.ts";

export const CLOUDFLARED_VERSION = "2026.10.4";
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

class RelayClientLockRemoveError extends Schema.TaggedError<
  RelayClientLockRemoveError,
  { readonly brand: unique symbol }
>()("RelayClientLockRemoveError", { lockPath: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Could not remove the relay client lock ${this.lockPath}.`;
  }
}

export class RelayClientInstallError extends Schema.TaggedError<
  RelayClientInstallError,
  { readonly brand: unique symbol }
>()("RelayClientInstallError", {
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
}) {}

const isRelayClientInstallError = Schema.is(RelayClientInstallError);

class CloudflaredCommandError extends Schema.TaggedError<
  CloudflaredCommandError,
  { readonly brand: unique symbol }
>()("CloudflaredCommandError", {
  command: Schema.String,
  exitCode: Schema.Number,
}) {}

export interface CloudflaredReleaseAsset {
  readonly url: string;
  readonly sha256: string;
  readonly archive: "binary" | "tgz";
}

const CLOUDFLARED_RELEASE_ASSETS: Readonly<
  Partial<Record<`${NodeJS.Platform}-${string}`, CloudflaredReleaseAsset>>
> = {
  "darwin-arm64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-arm64.tgz",
    sha256: "68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f",
    archive: "tgz",
  },
  "darwin-x64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-amd64.tgz",
    sha256: "f11fbef4207d715892331917dafd437f032cf4b7137ed64dea3008338c1c613d",
    archive: "tgz",
  },
  "linux-arm64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-arm64",
    sha256: "2b7203b4fb0ba28a0c1e12f8855ce2c25f76d266a8d5edafac5540b6812acff6",
    archive: "binary",
  },
  "linux-x64": {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64",
    sha256: "ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42",
    archive: "binary",
  },
};

const INSTALL_LOCK_RETRY_COUNT = 100;
const INSTALL_LOCK_RETRY_DELAY = "100 millis";
// Legacy locks have no owner; allow both ten-minute download stages and the install tail.
const INSTALL_LOCK_LEGACY_STALE_MS = 30 * 60 * 1_000;
const VERSION_PROBE_TIMEOUT = "10 seconds";
// Allow the first launch of a freshly downloaded binary more time than subsequent probes.
const INSTALL_VALIDATION_TIMEOUT = "2 minutes";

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
  /** Removes managed releases older than the pin, except the newest one. Call once the pin has connected. */
  readonly pruneManagedVersions: Effect.Effect<void>;
}

export function isPinnedManagedRelayClient(client: AvailableRelayClient): boolean {
  return client.source === "managed" && client.version === CLOUDFLARED_VERSION;
}

export class RelayClient extends Context.Service<RelayClient, RelayClientShape>()(
  "@t3tools/shared/relayClient",
) {}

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
    code === "ENOTEMPTY"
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

export type RelayClientTransportWarningKind =
  | "quic-timeout"
  | "edge-disconnect"
  | "tls-handshake-eof";

/** Classifies the repetitive cloudflared transport warnings the connector supervisor aggregates. */
export function classifyRelayClientTransportWarning(
  line: string,
): RelayClientTransportWarningKind | null {
  if (/\bTLS handshake with edge error:\s*EOF\b/iu.test(line)) return "tls-handshake-eof";
  if (/\btimeout: no recent network activity\b/u.test(line)) {
    return "quic-timeout";
  }
  if (
    /\berror="connection with edge closed"/u.test(line) ||
    /\bconnection with edge closed\b/iu.test(line)
  ) {
    return "edge-disconnect";
  }
  return null;
}

export interface RelayClientTransportWarningEvent {
  readonly kind: RelayClientTransportWarningKind;
  /** `emit` logs the line, `aggregate` flushes a folded warning, `suppress` folds it silently. */
  readonly action: "emit" | "aggregate" | "suppress";
  /** Lines represented by this event: 1 for the first line, the folded count for an aggregate. */
  readonly occurrences: number;
  readonly tlsEofStreak: number;
  /** Clear recovery guidance when consecutive edge TLS EOFs suggest backing off and using HTTP/2. */
  readonly recommendation: string | null;
  /** Suggested reconnect backoff when a TLS EOF streak trips the recovery threshold. */
  readonly backoffMs: number | null;
}

export interface RelayClientTransportWarningTrackerOptions {
  readonly aggregateIntervalMs?: number;
  readonly tlsEofThreshold?: number;
  readonly tlsEofWindowMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

const DEFAULT_TRANSPORT_WARNING_AGGREGATE_INTERVAL_MS = 30_000;
const DEFAULT_TLS_EOF_THRESHOLD = 3;
const DEFAULT_TLS_EOF_WINDOW_MS = 60_000;
const DEFAULT_TLS_EOF_BASE_BACKOFF_MS = 5_000;
const DEFAULT_TLS_EOF_MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Aggregates high-frequency cloudflared transport warnings: the first line is emitted, repeats are
 * folded until the interval elapses, and consecutive edge TLS EOFs escalate a backoff plus HTTP/2
 * fallback recommendation instead of flooding logs.
 */
export class RelayClientTransportWarningTracker {
  private readonly warnings = new Map<
    RelayClientTransportWarningKind,
    { at: number; pending: number }
  >();
  private readonly aggregateIntervalMs: number;
  private readonly tlsEofThreshold: number;
  private readonly tlsEofWindowMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private tlsEofStreak = 0;
  private lastTlsEofAtMs: number | null = null;
  private tlsEofEscalation = 0;

  constructor(options: RelayClientTransportWarningTrackerOptions = {}) {
    this.aggregateIntervalMs =
      options.aggregateIntervalMs ?? DEFAULT_TRANSPORT_WARNING_AGGREGATE_INTERVAL_MS;
    this.tlsEofThreshold = options.tlsEofThreshold ?? DEFAULT_TLS_EOF_THRESHOLD;
    this.tlsEofWindowMs = options.tlsEofWindowMs ?? DEFAULT_TLS_EOF_WINDOW_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_TLS_EOF_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_TLS_EOF_MAX_BACKOFF_MS;
  }

  registered(): void {
    this.tlsEofStreak = 0;
    this.lastTlsEofAtMs = null;
    this.tlsEofEscalation = 0;
  }

  record(line: string, nowMs: number): RelayClientTransportWarningEvent | null {
    const kind = classifyRelayClientTransportWarning(line);
    if (kind === null) return null;

    let tlsEofStreak = 0;
    let recommendation: string | null = null;
    let backoffMs: number | null = null;
    if (kind === "tls-handshake-eof") {
      const continues =
        this.lastTlsEofAtMs !== null && nowMs - this.lastTlsEofAtMs <= this.tlsEofWindowMs;
      this.tlsEofStreak = continues ? this.tlsEofStreak + 1 : 1;
      this.lastTlsEofAtMs = nowMs;
      tlsEofStreak = this.tlsEofStreak;
      if (this.tlsEofStreak >= this.tlsEofThreshold) {
        this.tlsEofStreak = 0;
        this.tlsEofEscalation += 1;
        backoffMs = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * 2 ** (this.tlsEofEscalation - 1),
        );
        recommendation = `Cloudflare edge TLS handshakes keep failing with EOF; back off reconnects for ${backoffMs}ms and keep the HTTP/2 protocol fallback ready.`;
      }
    }

    const warning = this.warnings.get(kind);
    if (warning === undefined) {
      this.warnings.set(kind, { at: nowMs, pending: 0 });
      return {
        kind,
        action: "emit",
        occurrences: 1,
        tlsEofStreak,
        recommendation,
        backoffMs,
      };
    }
    warning.pending += 1;
    if (nowMs - warning.at < this.aggregateIntervalMs && recommendation === null) {
      return {
        kind,
        action: "suppress",
        occurrences: warning.pending,
        tlsEofStreak,
        recommendation,
        backoffMs,
      };
    }
    const occurrences = warning.pending;
    warning.at = nowMs;
    warning.pending = 0;
    return {
      kind,
      action: "aggregate",
      occurrences,
      tlsEofStreak,
      recommendation,
      backoffMs,
    };
  }

  flushPending(): ReadonlyArray<{
    readonly kind: RelayClientTransportWarningKind;
    readonly occurrences: number;
  }> {
    const flushed: Array<{
      readonly kind: RelayClientTransportWarningKind;
      readonly occurrences: number;
    }> = [];
    for (const [kind, warning] of this.warnings) {
      if (warning.pending === 0) continue;
      flushed.push({ kind, occurrences: warning.pending });
      warning.pending = 0;
    }
    return flushed;
  }
}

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
    path.join(managedRoot, version, `${platform}-${arch}`, "cloudflared");
  const managedPath = managedPathFor(CLOUDFLARED_VERSION);

  const isExecutableFile = Effect.fn("cloudflared.isExecutableFile")(function* (
    executablePath: string,
  ) {
    const info = yield* fileSystem.stat(executablePath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return false;
    return (info.value.mode & 0o111) !== 0;
  });

  const runVersionProbe = Effect.fn("cloudflared.runVersionProbe")(function* (
    executablePath: string,
    timeout: Duration.Input,
  ) {
    return yield* spawner
      .string(ChildProcess.make(executablePath, ["version"], { stdin: "ignore", stderr: "ignore" }))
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
    if ((info.value.mode & 0o111) === 0) return null;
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
    // Keep the raw value so trimming never turns " :/bin" into an empty entry.
    const pathValue = (yield* HostProcess.Environment).PATH;
    if (!pathValue) return null;
    const cwd = yield* HostProcess.WorkingDirectory;
    for (const directory of pathValue.split(":")) {
      // POSIX shells search the working directory for an empty entry. Resolve it now: the
      // connector may be launched from elsewhere.
      const workingDirectoryEntry = directory === "";
      const entry = directory;
      if (entry.length === 0 && !workingDirectoryEntry) continue;
      const candidate = workingDirectoryEntry
        ? path.resolve(cwd, "cloudflared")
        : path.join(entry, "cloudflared");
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
      yield* fileSystem.remove(path.join(managedRoot, version), { recursive: true }).pipe(
        Effect.tap(() => Effect.logInfo("Removed an older managed relay client", { version })),
        Effect.catch((cause) =>
          Effect.logDebug("Could not remove an older managed relay client", { version, cause }),
        ),
      );
    }
  }).pipe(Effect.withSpan("cloudflared.pruneManagedVersions"));

  // Node can finish an in-flight rename after interruption. Wait for it before releasing the scope.
  const renameInstalledFile = (from: string, to: string) =>
    fileSystem.rename(from, to).pipe(Effect.uninterruptible);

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
        releaseAsset.archive === "tgz" ? "cloudflared.tgz" : "cloudflared",
      );
      const download = yield* downloadAsset(releaseAsset, report);
      yield* report("installing");
      yield* fileSystem
        .writeFile(archivePath, download)
        .pipe(wrapInstallFailure("write_failed", "Could not write the relay client download."));

      const executablePath = path.join(tempDirectory, "cloudflared");
      if (releaseAsset.archive === "tgz") {
        yield* runCommand("tar", ["-xzf", archivePath, "-C", tempDirectory]).pipe(
          wrapInstallFailure("write_failed", "Could not extract the relay client."),
        );
      }
      yield* fileSystem
        .chmod(executablePath, 0o755)
        .pipe(wrapInstallFailure("write_failed", "Could not make the relay client executable."));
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
      yield* renameInstalledFile(executablePath, stagedPath).pipe(
        wrapInstallFailure("write_failed", "Could not stage the relay client."),
      );
      yield* renameInstalledFile(stagedPath, managedPath).pipe(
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

  return RelayClient.of({ resolve, install, installWithProgress, pruneManagedVersions });
});

export const layerCloudflared = (options: CloudflaredRelayClientOptions) =>
  Layer.effect(RelayClient, makeCloudflaredRelayClient(options));
