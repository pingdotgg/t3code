// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import {
  ProviderDriverKind,
  type ProviderInstallState,
  type ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";
import { cliArchiveTarCommand, parseChecksums } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  isLauncherExecutable,
  localBinaryFingerprint,
  makeLocalBinaryProbeCache,
} from "./localBinaryProbe.ts";
import { selectManagedRelease } from "./managedRelease.ts";
import * as ModelManifest from "./ModelManifest.ts";

const DRIVER = ProviderDriverKind.make("codex");
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_FAILURE_BACKOFF_MS = 60_000;
const UPDATE_CHECK_TIMEOUT = "20 seconds";
const UPSTREAM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
const UPSTREAM_RELEASES_URL = "https://github.com/openai/codex/releases/download";
// An upstream release has no recorded size; current packages are about 160 MB.
const UPSTREAM_MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
});
const PackageManifest = Schema.Struct({
  layoutVersion: Schema.Literal(1),
  version: Version,
  target: Schema.String,
  entrypoint: Schema.String,
});
const decodeNpmCodexPackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.Literal("@openai/codex"), version: Schema.String }),
  ),
);
const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeNpmLatest = Schema.decodeUnknownEffect(Schema.Struct({ version: Version }));
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
export interface CodexReleaseAsset {
  readonly version: string;
  readonly target: string;
  readonly url: string;
  readonly sha256: string;
  /** Null for an upstream release, whose package checksum is published without a size. */
  readonly archiveBytes: number | null;
}
const RELEASES: Readonly<Record<string, CodexReleaseAsset>> = {
  "darwin-arm64": {
    version: "0.166.0",
    target: "aarch64-apple-darwin",
    url: "https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-aarch64-apple-darwin.tar.gz",
    sha256: "55a440cb579f970abe7c79ab181e54b0ea4c419be99f333bbd868eebac9c21f0",
    archiveBytes: 165951869,
  },
  "darwin-x64": {
    version: "0.166.0",
    target: "x86_64-apple-darwin",
    url: "https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-x86_64-apple-darwin.tar.gz",
    sha256: "1cb65690230be5982c654ba2655e3a3b594dce9c55b780e78bfdfeff829d7ad9",
    archiveBytes: 180076524,
  },
  "linux-arm64": {
    version: "0.166.0",
    target: "aarch64-unknown-linux-musl",
    url: "https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-aarch64-unknown-linux-musl.tar.gz",
    sha256: "7821b77dda2e6283fb1f63f3165177a271da8833e857cf673c6ca1c9db3bfcc6",
    archiveBytes: 187370368,
  },
  "linux-x64": {
    version: "0.166.0",
    target: "x86_64-unknown-linux-musl",
    url: "https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-x86_64-unknown-linux-musl.tar.gz",
    sha256: "1d44b28bc4ac9937d7d3532264baa68a507ce364956a0d4ebb856f331cdee254",
    archiveBytes: 199694962,
  },
  "win32-arm64": {
    version: "0.166.0",
    target: "aarch64-pc-windows-msvc",
    url: "https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-aarch64-pc-windows-msvc.tar.gz",
    sha256: "9383152a72f97bb5dd148493c8214e4fed38d805aa2c3297cb3739f7f130becf",
    archiveBytes: 187024318,
  },
  "win32-x64": {
    version: "0.166.0",
    target: "x86_64-pc-windows-msvc",
    url: "https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-x86_64-pc-windows-msvc.tar.gz",
    sha256: "d559bb88e74d471265857b93b7f19bc250dae527673b9191b33534478093f6bc",
    archiveBytes: 202589789,
  },
};
const resolveCodexReleaseAsset = (platform: NodeJS.Platform, arch: string) =>
  RELEASES[`${platform}-${arch}`] ?? null;
export class CodexInstallationError extends Schema.TaggedError<CodexInstallationError>()(
  "CodexInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}
const isInstallationError = Schema.is(CodexInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new CodexInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);
export interface CodexExecutable {
  readonly executablePath: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}
interface CodexInstallationService {
  readonly managedDirectory: string;
  readonly resolve: () => Effect.Effect<CodexExecutable, CodexInstallationError>;
  readonly acquire: () => Effect.Effect<CodexExecutable, CodexInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly start: Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly startVersion?: (
    version: string,
  ) => Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  /**
   * Looks up OpenAI's newest Codex release, at most hourly, and offers it
   * through `state.version` when it is newer than the managed install.
   */
  readonly checkForUpdate: Effect.Effect<void>;
  readonly checkForUpdateWithOptions?: (options?: {
    readonly force?: boolean;
  }) => Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, CodexInstallationError>;
}
export class CodexInstallation extends Context.Service<
  CodexInstallation,
  CodexInstallationService
>()("t3/provider/CodexInstallation") {
  static readonly layer = Layer.effect(
    CodexInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      return yield* makeCodexInstallation({
        baseDir: config.baseDir,
        ...(Option.isSome(serverSettings)
          ? {
              readHarnessPolicy: Effect.gen(function* () {
                const settings = yield* serverSettings.value.getSettings;
                const unreadable = yield* (
                  serverSettings.value.getUnreadableManagedHarnessVersions ??
                  Effect.succeed({
                    all: false,
                    drivers: new Set<ProviderDriverKind>(),
                  })
                );
                const hasUnreadablePin = unreadable.all || unreadable.drivers.has(DRIVER);
                return {
                  autoUpdateManagedHarnesses:
                    settings.autoUpdateManagedHarnesses && !hasUnreadablePin,
                  pinnedVersion: settings.managedHarnessVersions[DRIVER] ?? null,
                };
              }).pipe(
                Effect.orElseSucceed(() => ({
                  autoUpdateManagedHarnesses: false,
                  pinnedVersion: null,
                })),
              ),
            }
          : {}),
      });
    }),
  );
}
export interface CodexInstallationOptions {
  readonly baseDir: string;
  readonly releaseAsset?: CodexReleaseAsset | null;
  readonly readHarnessPolicy?: Effect.Effect<
    {
      readonly autoUpdateManagedHarnesses: boolean;
      readonly pinnedVersion: string | null;
    },
    CodexInstallationError
  >;
  readonly validate?: (
    executable: CodexExecutable,
    expectedVersion: string,
  ) => Effect.Effect<void, CodexInstallationError, Scope.Scope>;
}
const isRunning = (state: ProviderInstallState) =>
  ["downloading", "extracting", "verifying"].includes(state.phase);
export const makeCodexInstallation = Effect.fn("makeCodexInstallation")(function* (
  options: CodexInstallationOptions,
) {
  const manifestService = yield* ModelManifest.ModelManifest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const arch = yield* HostProcess.Architecture;
  const asset =
    options.releaseAsset === undefined
      ? resolveCodexReleaseAsset(platform, arch)
      : options.releaseAsset;
  const managedDirectory = path.join(options.baseDir, "tools", "codex");
  const activePath = path.join(managedDirectory, "active.json");
  const localProbePath = path.join(options.baseDir, "caches", "codex-local-probe.json");
  const executableName = platform === "win32" ? "codex.exe" : "codex";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let upstream: CodexReleaseAsset | null = null;
  let upstreamCheckedAt: number | null = null;
  let upstreamFailedAt: number | null = null;

  // A local Codex is used as is, so only a managed install is ever updated.
  const managedVersion = (current: ProviderInstallState) =>
    current.source === "managed" ? current.installedVersion : null;
  // What `start` installs next. Clients compare `version` with
  // `installedVersion` to offer an update.
  const offer = (installedVersion: string | null) => {
    const release = selectManagedRelease(installedVersion, asset, upstream);
    const latestVersion =
      upstream && (!asset || compareSemverVersions(upstream.version, asset.version) > 0)
        ? upstream.version
        : (asset?.version ?? null);
    const versions = new Set<string>();
    for (const candidate of [upstream?.version, asset?.version, installedVersion]) {
      if (candidate) versions.add(candidate);
    }
    const availableVersions = [...versions].toSorted((left, right) =>
      compareSemverVersions(right, left),
    );
    return {
      version: release?.version ?? installedVersion,
      latestVersion,
      availableVersions,
      totalBytes: release?.archiveBytes ?? null,
    };
  };

  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    ...offer(null),
    installedVersion: null,
    executablePath: null,
    canRemove: false,
    message: null,
  });
  const readRecord = Effect.fn("CodexInstallation.readRecord")(function* <A>(
    file: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(file);
    if (info.type !== "File" || Number(info.size) > 8192)
      return yield* installationError(
        "resolve",
        "The managed Codex installation record is invalid. Reinstall Codex.",
      );
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(file),
    );
  });
  const fromDirectory = Effect.fn("CodexInstallation.fromDirectory")(function* (
    directory: string,
    version: string,
    target: string,
  ) {
    const manifest = yield* readRecord(path.join(directory, "codex-package.json"), PackageManifest);
    if (
      manifest.version !== version ||
      manifest.target !== target ||
      manifest.entrypoint !== `bin/${executableName}`
    )
      return yield* installationError(
        "verify",
        "The downloaded Codex package does not match the expected release.",
      );
    for (const name of [
      `bin/${executableName}`,
      `bin/codex-code-mode-host${platform === "win32" ? ".exe" : ""}`,
      `codex-path/rg${platform === "win32" ? ".exe" : ""}`,
    ]) {
      const info = yield* fs.stat(path.join(directory, name));
      if (
        info.type !== "File" ||
        Number(info.size) === 0 ||
        (platform !== "win32" && (info.mode & 0o111) === 0)
      )
        return yield* installationError(
          "verify",
          "The managed Codex package is incomplete. Reinstall Codex.",
        );
    }
    return {
      executablePath: path.join(directory, "bin", executableName),
      source: "managed",
      version,
      managedVersionDirectory: directory,
    } satisfies CodexExecutable;
  });
  const completedRelease = Effect.fn("CodexInstallation.completedRelease")(function* (
    version: string,
  ) {
    yield* decodeVersion(version);
    const directory = path.join(managedDirectory, version);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version)
      return yield* installationError(
        "resolve",
        "The managed Codex installation record has the wrong version.",
      );
    return yield* fromDirectory(directory, version, record.target);
  });
  const compatibility = Effect.fn("CodexInstallation.compatibility")(function* (version: string) {
    return ModelManifest.providerCompatibility(yield* manifestService.current, DRIVER, version);
  });
  const isSupported = (version: string) =>
    compatibility(version).pipe(Effect.map((advisory) => advisory?.status === "supported"));
  // Forgets what the manifest withdrew after it was seen. Managed resolution
  // refuses a withdrawn install, so the pin replaces it rather than a re-check.
  const keptInstall = Effect.fn("CodexInstallation.keptInstall")(function* (
    installedVersion: string | null,
  ) {
    if (upstream && !(yield* isSupported(upstream.version))) upstream = null;
    return installedVersion !== null && (yield* isSupported(installedVersion))
      ? installedVersion
      : null;
  });
  // npm names the latest stable release; its GitHub release lists the package
  // checksums, so an upstream update stays SHA-256 verified.
  const lookupUpstream = Effect.gen(function* () {
    if (!asset) return null;
    const latest = yield* http
      .execute(HttpClientRequest.get(UPSTREAM_LATEST_URL))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const { version } = yield* latest.json.pipe(Effect.flatMap(decodeNpmLatest));
    // Managed resolution refuses anything else, so offering it would break sessions.
    if (!(yield* isSupported(version))) return null;
    const releaseUrl = `${UPSTREAM_RELEASES_URL}/rust-v${version}`;
    const checksums = yield* http
      .execute(HttpClientRequest.get(`${releaseUrl}/codex-package_SHA256SUMS`))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
      );
    const fileName = `codex-package-${asset.target}.tar.gz`;
    const sha256 = parseChecksums(checksums).get(fileName);
    if (!sha256) return null;
    return {
      version,
      target: asset.target,
      url: `${releaseUrl}/${fileName}`,
      sha256,
      archiveBytes: null,
    } satisfies CodexReleaseAsset;
  });
  // A check already in flight covers concurrent subscribers, including when it fails.
  const checkForUpdateWithOptions = (checkOptions?: { readonly force?: boolean }) =>
    updateCheckGate
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const force = checkOptions?.force === true;
          const cacheValid =
            !force &&
            ((upstreamCheckedAt !== null && now - upstreamCheckedAt < UPDATE_CHECK_INTERVAL_MS) ||
              (upstreamFailedAt !== null &&
                now - upstreamFailedAt < UPDATE_CHECK_FAILURE_BACKOFF_MS));
          if (!cacheValid) {
            const fetched = yield* lookupUpstream.pipe(
              Effect.timeout(UPDATE_CHECK_TIMEOUT),
              Effect.option,
            );
            if (Option.isSome(fetched)) {
              upstream = fetched.value;
              upstreamCheckedAt = now;
              upstreamFailedAt = null;
            } else {
              upstreamFailedAt = now;
            }
          }
          // A running install already published the release it is installing.
          yield* SubscriptionRef.updateEffect(state, (current) =>
            isRunning(current)
              ? Effect.succeed(current)
              : keptInstall(managedVersion(current)).pipe(
                  Effect.map((kept) => ({ ...current, ...offer(kept) })),
                ),
          );
        }),
      )
      .pipe(Effect.ignore);
  const checkForUpdate = checkForUpdateWithOptions();
  const resolveManaged = Effect.fn("CodexInstallation.resolveManaged")(
    function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      const executable = yield* completedRelease(active.version);
      const advisory = yield* compatibility(executable.version);
      if (advisory?.status !== "supported")
        return yield* installationError(
          "resolve",
          advisory?.message ?? "Update the managed Codex installation to continue.",
        );
      return executable;
    },
    Effect.mapError(
      wrapFailure("resolve", "Codex is not installed in T3 Code. Install it to continue."),
    ),
  );
  const acquire = Effect.fn("CodexInstallation.acquire")(function* () {
    return yield* Effect.acquireRelease(
      gate.withPermit(
        resolve().pipe(
          Effect.tap((executable) =>
            Effect.sync(() => {
              const key = executable.managedVersionDirectory ?? executable.executablePath;
              leases.set(key, (leases.get(key) ?? 0) + 1);
            }),
          ),
        ),
      ),
      (executable) =>
        Effect.sync(() => {
          const key = executable.managedVersionDirectory ?? executable.executablePath;
          const remaining = (leases.get(key) ?? 1) - 1;
          if (remaining > 0) leases.set(key, remaining);
          else leases.delete(key);
        }),
    );
  });
  const runCommand = Effect.fn("CodexInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, { shell: resolved.shell }),
    );
    const [output, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0)
      return yield* installationError(
        "verify",
        "Could not unpack or start the downloaded Codex package.",
      );
    return output;
  }, Effect.scoped);
  // Native Codex needs its adjacent host; launchers resolve their own payloads.
  const localKind = Effect.fn("CodexInstallation.localKind")(
    function* (realExecutablePath: string) {
      if (yield* isLauncherExecutable({ realExecutablePath, platform, fs, path })) {
        return "launcher";
      }
      const info = yield* fs.stat(
        path.join(
          path.dirname(realExecutablePath),
          `codex-code-mode-host${platform === "win32" ? ".exe" : ""}`,
        ),
      );
      return info.type === "File" &&
        Number(info.size) > 0 &&
        (platform === "win32" || (info.mode & 0o111) !== 0)
        ? "native"
        : null;
    },
    Effect.orElseSucceed(() => null),
  );
  // npm's shim (Windows) or bin symlink (POSIX) stays the same across upgrades; its package does not.
  const npmCodexVersion = Effect.fn("CodexInstallation.npmCodexVersion")(function* (
    executablePath: string,
    realExecutablePath: string,
  ) {
    for (const manifest of [
      path.join(path.dirname(executablePath), "node_modules", "@openai", "codex", "package.json"),
      path.join(path.dirname(realExecutablePath), "..", "package.json"),
    ]) {
      const pkg = yield* fs
        .readFileString(manifest)
        .pipe(Effect.flatMap(decodeNpmCodexPackage), Effect.option);
      if (Option.isSome(pkg)) return pkg.value.version;
    }
    return null;
  });
  // A failed or timed-out check can be temporary, so it is retried instead of cached until restart.
  const localProbeCache = makeLocalBinaryProbeCache({
    probePath: localProbePath,
    fs,
    path,
    shouldRetry: (version) => version === null,
  });
  const resolveLocal = Effect.fn("CodexInstallation.resolveLocal")(
    function* () {
      const executablePath = yield* resolveCommandPath("codex", { env: environment }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (executablePath === null) return null;
      // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
      const realExecutablePath = yield* fs.realPath(executablePath);
      const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
      if (
        realExecutablePath.startsWith(
          `${Option.getOrElse(realManaged, () => managedDirectory)}${path.sep}`,
        )
      )
        return null;
      const kind = yield* localKind(realExecutablePath);
      if (kind === null) return null;
      // A launcher's own file cannot show a Codex switch, so only a native binary or npm's package persists.
      const npmVersion =
        kind === "launcher" ? yield* npmCodexVersion(executablePath, realExecutablePath) : null;
      const persists = kind === "native" || npmVersion !== null;
      const info = yield* fs.stat(executablePath);
      const fingerprint = localBinaryFingerprint({ realExecutablePath, info, extra: npmVersion });
      const version = yield* localProbeCache.probe({
        executablePath,
        fingerprint,
        persists,
        run: Effect.gen(function* () {
          const output = yield* runCommand(executablePath, ["--version"]);
          const parsed = /^codex-cli (\d+\.\d+\.\d+)$/u.exec(output.trim())?.[1];
          if (!parsed) return null;
          yield* runCommand(executablePath, ["app-server", "--help"]);
          return parsed;
        }).pipe(
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => null),
        ),
      });
      if (!version) return null;
      const advisory = yield* compatibility(version);
      return advisory?.status === "supported"
        ? ({
            executablePath,
            source: "local",
            version,
            managedVersionDirectory: null,
          } satisfies CodexExecutable)
        : null;
    },
    Effect.orElseSucceed(() => null),
  );
  const resolve = Effect.fn("CodexInstallation.resolve")(function* () {
    const managed = yield* resolveManaged().pipe(Effect.option);
    if (Option.isSome(managed)) return managed.value;
    const local = yield* resolveLocal();
    return local ?? (yield* resolveManaged());
  });
  const reuseLocal = Effect.fn("CodexInstallation.reuseLocal")(function* () {
    const local = yield* resolveLocal();
    if (!local) return false;
    yield* SubscriptionRef.update(
      state,
      (current) =>
        ({
          ...current,
          phase: "succeeded",
          source: "local",
          operationId: null,
          installedVersion: local.version,
          executablePath: local.executablePath,
          downloadedBytes: 0,
          totalBytes: null,
          message: null,
        }) satisfies ProviderInstallState,
    );
    return true;
  });
  const withValidationTimeout = Effect.timeoutOrElse({
    duration: "90 seconds",
    orElse: () =>
      Effect.fail(
        installationError(
          "verify",
          "Codex runtime verification timed out after 90 seconds. Check this environment's server logs for startup errors, then retry installation.",
        ),
      ),
  });
  const validate =
    options.validate ??
    Effect.fn("CodexInstallation.validate")(
      function* (executable: CodexExecutable, version: string) {
        const output = yield* runCommand(executable.executablePath, ["--version"]);
        if (output.trim() !== `codex-cli ${version}`)
          return yield* installationError(
            "verify",
            "The downloaded Codex executable has the wrong version.",
          );
      },
      Effect.mapError(wrapFailure("verify", "The downloaded Codex runtime could not start.")),
    );
  // Each update lands in its own directory. Best effort: a busy gate means a session is
  // resolving, so the next start or update finishes the cleanup.
  const pruneInactiveReleases = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (
        entry === active.version ||
        Option.isNone(yield* decodeVersion(entry).pipe(Effect.option))
      )
        continue;
      const directory = path.join(managedDirectory, entry);
      if (leases.has(directory)) continue;
      yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }).pipe(
    gate.withPermitsIfAvailable(1),
    Effect.ignore,
    Effect.withSpan("CodexInstallation.pruneInactiveReleases"),
  );

  const install = Effect.fn("CodexInstallation.install")(
    function* (release: CodexReleaseAsset) {
      const ensureEligible = Effect.fn("CodexInstallation.ensureEligible")(function* () {
        if (release.version !== asset?.version && !(yield* isSupported(release.version))) {
          return yield* installationError(
            "verify",
            "This Codex release was withdrawn. Check for updates and try again.",
          );
        }
      });
      yield* decodeVersion(release.version);
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));
      const destination = path.join(managedDirectory, release.version);
      const activate = Effect.fn("CodexInstallation.activate")(
        function* () {
          const executable = yield* completedRelease(release.version);
          const temporary = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: ".active-",
          });
          const pointer = path.join(temporary, "active.json");
          yield* fs.writeFileString(pointer, yield* encodeActive({ version: release.version }), {
            mode: 0o600,
            flag: "wx",
          });
          yield* ensureEligible();
          yield* fs.rename(pointer, activePath);
          yield* pruneInactiveReleases;
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                ...offer(release.version),
                phase: "succeeded",
                source: "managed",
                installedVersion: release.version,
                executablePath: executable.executablePath,
                message: null,
              }) satisfies ProviderInstallState,
          );
        },
        Effect.scoped,
        Effect.uninterruptible,
      );
      if (yield* fs.exists(destination)) {
        const existing = yield* completedRelease(release.version);
        const record = yield* readRecord(
          path.join(destination, ".install-complete.json"),
          InstalledRelease,
        );
        if (record.sha256 !== release.sha256 || record.target !== release.target)
          return yield* installationError(
            "verify",
            "The existing managed Codex release differs from the official package. Remove it and reinstall.",
          );
        yield* ensureEligible();
        yield* validate(existing, release.version).pipe(Effect.scoped, withValidationTimeout);
        yield* activate();
        return;
      }
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(staging, "download.tar.gz");
      const runtime = path.join(staging, "runtime");
      yield* fs.makeDirectory(runtime);
      const hash = NodeCrypto.createHash("sha256");
      const maxArchiveBytes = release.archiveBytes ?? UPSTREAM_MAX_ARCHIVE_BYTES;
      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;
      const response = yield* http
        .execute(HttpClientRequest.get(release.url))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > maxArchiveBytes)
              return yield* installationError(
                "download",
                "The Codex download exceeded the expected release size.",
              );
            hash.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (now - lastProgressAt >= 250 || downloadedBytes === release.archiveBytes) {
              lastProgressAt = now;
              yield* SubscriptionRef.update(state, (current) => ({ ...current, downloadedBytes }));
            }
          }),
        ),
        Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
        Effect.timeout("45 minutes"),
        Effect.catchTags({
          TimeoutError: (cause) =>
            installationError(
              "download",
              "The Codex download timed out. Retry installation.",
              cause,
            ),
        }),
      );
      if (
        (release.archiveBytes !== null && downloadedBytes !== release.archiveBytes) ||
        hash.digest("hex") !== release.sha256
      )
        return yield* installationError(
          "download",
          "The Codex download failed its size or SHA-256 check. Nothing was installed.",
        );
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "extracting",
            message: "Extracting Codex.",
          }) satisfies ProviderInstallState,
      );
      // Bare `tar` on Windows can resolve to Git's MSYS tar, which reads `C:\...` as a remote host.
      const tarCommand = cliArchiveTarCommand(platform, environment);
      const entries = (yield* runCommand(tarCommand, ["-tzf", archivePath])).trim().split(/\r?\n/u);
      const types = (yield* runCommand(tarCommand, ["-tvzf", archivePath])).trim().split(/\r?\n/u);
      if (
        entries.length > 10000 ||
        entries.length !== types.length ||
        types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
        entries.some((entry) => {
          const parts = entry.replace(/\/$/u, "").split("/");
          return (
            !entry ||
            entry.includes("\\") ||
            entry.startsWith("/") ||
            parts.some((part) => part === ".." || part === "." || part === "" || part.includes(":"))
          );
        })
      )
        return yield* installationError("extract", "The Codex archive contains unsafe entries.");
      yield* runCommand(tarCommand, ["-xzf", archivePath, "-C", runtime]);
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "verifying",
            message: "Checking Codex.",
          }) satisfies ProviderInstallState,
      );
      const executable = yield* fromDirectory(runtime, release.version, release.target);
      yield* ensureEligible();
      yield* validate(executable, release.version).pipe(Effect.scoped, withValidationTimeout);
      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeRecord({
          version: release.version,
          target: release.target,
          sha256: release.sha256,
        }),
        { flag: "wx", mode: 0o600 },
      );
      // Windows Defender or process rundown may retain codex.exe handles briefly after --version exits.
      const renameRuntime = fs.rename(runtime, destination);
      yield* platform === "win32"
        ? renameRuntime.pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
        : renameRuntime;
      yield* activate();
    },
    Effect.scoped,
    Effect.catchTags({
      HttpClientError: (cause) => {
        const httpStatus =
          cause.reason._tag === "StatusCodeError" ? cause.reason.response.status : undefined;
        return new CodexInstallationError({
          operation: "download",
          detail:
            httpStatus === undefined
              ? "The Codex download was interrupted. Check your internet connection, then retry installation."
              : `The Codex download server returned HTTP ${httpStatus}. Try again later.`,
          cause,
        });
      },
    }),
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install Codex. Check disk space and directory access, then try again.",
      ),
    ),
  );
  // Nothing newer is known, so "reinstall" re-checks the active runtime rather
  // than replacing it with an older pinned release.
  const reverify = Effect.fn("CodexInstallation.reverify")(
    function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      const executable = yield* completedRelease(active.version);
      yield* validate(executable, executable.version).pipe(Effect.scoped, withValidationTimeout);
      const kept = yield* keptInstall(executable.version);
      if (kept === null) {
        yield* SubscriptionRef.update(state, (current) => ({ ...current, ...offer(kept) }));
        return yield* installationError(
          "verify",
          "This Codex release was withdrawn. Check for updates and try again.",
        );
      }
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            ...offer(kept),
            phase: "succeeded",
            source: "managed",
            installedVersion: executable.version,
            executablePath: executable.executablePath,
            message: null,
          }) satisfies ProviderInstallState,
      );
    },
    Effect.mapError(
      wrapFailure(
        "verify",
        "The installed Codex runtime could not start. Remove it and reinstall.",
      ),
    ),
  );
  const start = gate
    .withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (isRunning(current)) return current;
        if (
          current.source !== "managed" &&
          !(yield* fs.exists(activePath)) &&
          (yield* reuseLocal())
        ) {
          return yield* SubscriptionRef.get(state);
        }
        const installedVersion = yield* keptInstall(managedVersion(current));
        const release = selectManagedRelease(installedVersion, asset, upstream);
        if (!release && installedVersion === null) {
          return yield* installationError(
            "start",
            `OpenAI does not publish a Codex runtime for ${platform}-${arch}. Use a supported remote environment or a custom executable.`,
          );
        }
        const operationId = yield* random.uuidV4();
        const next: ProviderInstallState = {
          ...current,
          operationId,
          phase: release ? "downloading" : "verifying",
          downloadedBytes: 0,
          ...offer(installedVersion),
          message: release ? "Downloading Codex." : "Checking Codex.",
        };
        yield* SubscriptionRef.set(state, next);
        const work = (release ? install(release) : reverify()).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? SubscriptionRef.update(state, (value) => {
                  if (value.operationId !== operationId || value.phase === "succeeded")
                    return value;
                  const error = Cause.findErrorOption(exit.cause);
                  const cancelled = Cause.hasInterruptsOnly(exit.cause);
                  return {
                    ...value,
                    phase: cancelled ? "cancelled" : "failed",
                    message: cancelled
                      ? "Installation cancelled. The previous runtime is unchanged."
                      : Option.isSome(error)
                        ? error.value.detail
                        : "Could not finish the Codex installation. Check disk space and directory access.",
                  } satisfies ProviderInstallState;
                })
              : Effect.void,
          ),
          Effect.ignoreCause,
          Effect.ensuring(
            Effect.sync(() => {
              if (running?.operationId === operationId) running = undefined;
            }),
          ),
        );
        const fiber = yield* Effect.forkIn(Effect.interruptible(work), serviceScope);
        running = { operationId, fiber };
        return next;
      }).pipe(Effect.uninterruptible),
    )
    .pipe(Effect.mapError(wrapFailure("start", "Could not start the Codex installation.")));

  const lookupReleaseForVersion = Effect.fn("CodexInstallation.lookupReleaseForVersion")(function* (
    version: string,
  ) {
    if (!asset) return null;
    yield* decodeVersion(version);
    if (version === asset.version) return asset;
    if (upstream && upstream.version === version) return upstream;
    const releaseUrl = `${UPSTREAM_RELEASES_URL}/rust-v${version}`;
    const checksums = yield* http
      .execute(HttpClientRequest.get(`${releaseUrl}/codex-package_SHA256SUMS`))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout(UPDATE_CHECK_TIMEOUT),
      );
    const fileName = `codex-package-${asset.target}.tar.gz`;
    const sha256 = parseChecksums(checksums).get(fileName);
    if (!sha256) return null;
    return {
      version,
      target: asset.target,
      url: `${releaseUrl}/${fileName}`,
      sha256,
      archiveBytes: null,
    } satisfies CodexReleaseAsset;
  });

  const startVersion = Effect.fn("CodexInstallation.startVersion")(function* (
    targetVersion: string,
  ) {
    const initial = yield* SubscriptionRef.get(state);
    if (isRunning(initial)) return initial;
    const release = yield* lookupReleaseForVersion(targetVersion).pipe(
      Effect.mapError(
        wrapFailure(
          "start",
          `Could not resolve Codex v${targetVersion} release metadata and SHA-256 checksums.`,
        ),
      ),
    );
    if (!release) {
      return yield* installationError(
        "start",
        `OpenAI does not publish a managed Codex package for v${targetVersion} on ${platform}-${arch}.`,
      );
    }
    return yield* gate
      .withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (isRunning(current)) return current;
          const operationId = yield* random.uuidV4();
          const next: ProviderInstallState = {
            ...current,
            operationId,
            phase: "downloading",
            downloadedBytes: 0,
            version: release.version,
            totalBytes: release.archiveBytes,
            message: `Downloading Codex v${release.version}.`,
          };
          yield* SubscriptionRef.set(state, next);
          const work = install(release).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? SubscriptionRef.update(state, (value) => {
                    if (value.operationId !== operationId || value.phase === "succeeded")
                      return value;
                    const error = Cause.findErrorOption(exit.cause);
                    const cancelled = Cause.hasInterruptsOnly(exit.cause);
                    return {
                      ...value,
                      phase: cancelled ? "cancelled" : "failed",
                      message: cancelled
                        ? "Installation cancelled. The previous runtime is unchanged."
                        : Option.isSome(error)
                          ? error.value.detail
                          : "Could not finish the Codex installation. Check disk space and directory access.",
                    } satisfies ProviderInstallState;
                  })
                : Effect.void,
            ),
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                if (running?.operationId === operationId) running = undefined;
              }),
            ),
          );
          const fiber = yield* Effect.forkIn(Effect.interruptible(work), serviceScope);
          running = { operationId, fiber };
          return next;
        }).pipe(Effect.uninterruptible),
      )
      .pipe(Effect.mapError(wrapFailure("start", "Could not start the Codex installation.")));
  });

  const cancel = Effect.fn("CodexInstallation.cancel")(function* (operationId: string) {
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (current.operationId !== operationId) {
          return yield* installationError(
            "cancel",
            "This installation is no longer current. Refresh its status before cancelling.",
          );
        }
        if (running?.operationId === operationId && isRunning(current)) {
          yield* Fiber.interrupt(running.fiber);
        }
        return yield* SubscriptionRef.get(state);
      }),
    );
  });

  const remove = Effect.fn("CodexInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop Codex sessions and sign-in flows before removing its managed runtime.",
            );
          }
          const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
          if (Option.isSome(realManaged)) {
            for (const binary of protectedBinaryPaths) {
              const resolved = yield* fs.realPath(binary).pipe(Effect.option);
              const candidate = Option.getOrElse(resolved, () => path.resolve(binary));
              if (candidate.startsWith(`${realManaged.value}${path.sep}`))
                return yield* installationError(
                  "remove",
                  "A provider instance uses a custom path inside managed Codex. Clear that path before removing it.",
                );
            }
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                ...offer(null),
                operationId: null,
                phase: "idle",
                downloadedBytes: 0,
                installedVersion: null,
                executablePath: null,
                source: null,
                canRemove: false,
                message: null,
              }) satisfies ProviderInstallState,
          );
          yield* reuseLocal();
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.mapError(
      wrapFailure(
        "remove",
        "Could not remove the managed Codex runtime. Check for open processes and try again.",
      ),
    ),
  );

  yield* Effect.gen(function* () {
    // Shared-home installs do not refresh parent mtimes; remove only staging directories far older than the 45-minute download cap.
    let canRemove = false;
    if (yield* fs.exists(managedDirectory)) {
      const entries = yield* fs
        .readDirectory(managedDirectory)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const now = yield* Clock.currentTimeMillis;
      for (const entry of entries) {
        if (!entry.startsWith(".install-") && !entry.startsWith(".active-")) continue;
        const target = path.join(managedDirectory, entry);
        const info = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const modifiedAt = Option.match(info.value.mtime, {
          onNone: () => now,
          onSome: (date) => date.getTime(),
        });
        if (now - modifiedAt < STAGING_STALE_AFTER_MS) continue;
        yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
      }
      // Keep the empty root to avoid racing new staging directories; unreadable roots remain removable.
      const remaining = yield* fs.readDirectory(managedDirectory).pipe(Effect.option);
      canRemove = Option.isNone(remaining) || remaining.value.length > 0;
    }
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
    if (!(yield* fs.exists(activePath))) {
      yield* reuseLocal();
      return;
    }
    const active = yield* readRecord(activePath, ActiveRelease);
    const installed = yield* completedRelease(active.version);
    const kept = yield* keptInstall(installed.version);
    yield* SubscriptionRef.update(
      state,
      (current) =>
        ({
          ...current,
          ...offer(kept),
          installedVersion: installed.version,
          executablePath: installed.executablePath,
          source: "managed",
        }) satisfies ProviderInstallState,
    );
    const harnessPolicy = options.readHarnessPolicy
      ? yield* options.readHarnessPolicy.pipe(
          Effect.orElseSucceed(() => ({ autoUpdateManagedHarnesses: false, pinnedVersion: null })),
        )
      : { autoUpdateManagedHarnesses: true, pinnedVersion: null };
    // A supported older runtime still resolves, so a raised pin needs its own update unless disabled or pinned.
    if (
      asset &&
      harnessPolicy.autoUpdateManagedHarnesses &&
      harnessPolicy.pinnedVersion === null &&
      compareSemverVersions(installed.version, asset.version) < 0
    ) {
      yield* start.pipe(Effect.ignore);
    }
  }).pipe(
    Effect.catch(() =>
      SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "failed",
            message: "The managed Codex runtime is incomplete. Remove it and reinstall.",
          }) satisfies ProviderInstallState,
      ),
    ),
  );

  // A startup install prunes when it activates; pruning now could delete the release it is verifying.
  if (!isRunning(yield* SubscriptionRef.get(state))) yield* pruneInactiveReleases;

  return CodexInstallation.of({
    managedDirectory,
    resolve,
    acquire,
    compatibility,
    start,
    startVersion,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    checkForUpdateWithOptions,
    remove,
  });
});
