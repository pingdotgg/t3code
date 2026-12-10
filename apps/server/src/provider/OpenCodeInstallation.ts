// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  resolveCommandPath,
  resolveCommandPaths,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const DRIVER = ProviderDriverKind.make("opencode");
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_TIMEOUT = "20 seconds";
const VALIDATION_TIMEOUT = "30 seconds";
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const LATEST_CLI_METADATA_URL = "https://opencode.ai/update/api/latest/cli/npm";
const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ReleaseDirectory = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u),
);
const ActiveRelease = Schema.Struct({
  version: Version,
  directory: Schema.optionalKey(ReleaseDirectory),
});
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  digest: Schema.String,
});
const LatestCliMetadata = Schema.Struct({
  version: Version,
  package: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(
    Schema.Struct({
      package: Schema.optionalKey(Schema.String),
    }),
  ),
});
const NpmPackageVersionMetadata = Schema.Struct({
  version: Version,
  dist: Schema.Struct({
    tarball: Schema.String,
    integrity: Schema.optionalKey(Schema.String),
    shasum: Schema.optionalKey(Schema.String),
  }),
});

const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeReleaseDirectory = Schema.decodeUnknownEffect(ReleaseDirectory);
const decodeLatestCliMetadata = Schema.decodeUnknownEffect(LatestCliMetadata);
const decodeNpmPackageVersion = Schema.decodeUnknownEffect(NpmPackageVersionMetadata);
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));

interface OpenCodeReleaseAsset {
  readonly version: string;
  readonly target: string;
  readonly packageName: string;
  readonly url: string;
  readonly integrity: string | null;
  readonly shasum: string | null;
}

export class OpenCodeInstallationError extends Schema.TaggedError<OpenCodeInstallationError>()(
  "OpenCodeInstallationError",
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

const isInstallationError = Schema.is(OpenCodeInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new OpenCodeInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

export type OpenCodeLocalGeneration = "v1" | "v2" | "absent" | "unknown";

interface OpenCodeInstallationService {
  readonly managedDirectory: string;
  readonly canInstall: boolean;
  readonly resolveBinaryPath: Effect.Effect<string | null>;
  readonly acquireLease: (binaryPath: string) => Effect.Effect<boolean, never, Scope.Scope>;
  readonly probeLocalGeneration: (
    env: NodeJS.ProcessEnv,
    binaryPath?: string,
  ) => Effect.Effect<OpenCodeLocalGeneration>;
  readonly start: Effect.Effect<ProviderInstallState, OpenCodeInstallationError>;
  readonly startWithGuard: (
    beforeAdmit: (hasManagedBinary: boolean) => Effect.Effect<void, OpenCodeInstallationError>,
  ) => Effect.Effect<ProviderInstallState, OpenCodeInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, OpenCodeInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, OpenCodeInstallationError>;
}

export class OpenCodeInstallation extends Context.Service<
  OpenCodeInstallation,
  OpenCodeInstallationService
>()("t3/provider/OpenCodeInstallation") {
  static readonly layer = Layer.effect(
    OpenCodeInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const environment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const protectedBinaryPaths = settings.getSettings.pipe(
        Effect.flatMap((current) =>
          Effect.forEach(
            Object.values(deriveProviderInstanceConfigMap(current)),
            Effect.fnUntraced(function* (entry) {
              if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
                return [];
              }
              const rawBinaryPath = entry.config.binaryPath.trim();
              const binaryPath = expandHomePath(rawBinaryPath, homeDirectory);
              const resolved = yield* resolveCommandPath(binaryPath, {
                env: yield* mergeProviderInstanceEnvironment(entry.environment, environment).pipe(
                  Effect.provideService(HostProcess.Platform, platform),
                  Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
                ),
              }).pipe(
                Effect.provideService(HostProcess.Platform, platform),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
              return [
                rawBinaryPath,
                ...(binaryPath !== rawBinaryPath ? [binaryPath] : []),
                ...(resolved === null ? [] : [resolved]),
              ];
            }),
          ),
        ),
        Effect.map((lists) => lists.flat()),
        Effect.mapError(wrapFailure("prune", "Could not read configured OpenCode binary paths.")),
      );
      return yield* makeOpenCodeInstallation({
        baseDir: config.baseDir,
        protectedBinaryPaths,
      });
    }),
  );
}

interface OpenCodeInstallationOptions {
  readonly baseDir: string;
  readonly protectedBinaryPaths?: Effect.Effect<ReadonlyArray<string>, OpenCodeInstallationError>;
  readonly resolveRelease?: () => Effect.Effect<
    OpenCodeReleaseAsset | null,
    OpenCodeInstallationError
  >;
  readonly validate?: (
    executablePath: string,
    expectedVersion: string,
  ) => Effect.Effect<void, OpenCodeInstallationError>;
}

const isRunning = (state: ProviderInstallState) =>
  state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying";

function resolveBaseOsArch(
  platform: NodeJS.Platform,
  arch: string,
): { readonly os: "darwin" | "linux" | "windows"; readonly arch: "x64" | "arm64" } | null {
  const os =
    platform === "darwin"
      ? "darwin"
      : platform === "linux"
        ? "linux"
        : platform === "win32"
          ? "windows"
          : null;
  const normalizedArch = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  if (os === null || normalizedArch === null) return null;
  return { os, arch: normalizedArch };
}

function parseVersionFromOutput(output: string): string | null {
  const match = /\bv?(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)\b/u.exec(output.trim());
  return match?.[1] ?? null;
}

interface DigestSpec {
  readonly algorithm: "sha512" | "sha384" | "sha256" | "sha1";
  readonly encoding: "base64" | "hex";
  readonly expected: string;
  readonly recordDigest: string;
}

function resolveDigestSpec(release: OpenCodeReleaseAsset): DigestSpec | null {
  const integrity = release.integrity?.trim();
  if (integrity) {
    const tokens = integrity.split(/\s+/u).filter(Boolean);
    for (const algorithm of ["sha512", "sha384", "sha256"] as const) {
      const pattern = new RegExp(`^${algorithm}-([A-Za-z0-9+/]+=*)$`, "u");
      for (const token of tokens) {
        const match = pattern.exec(token);
        if (match?.[1]) {
          return {
            algorithm,
            encoding: "base64",
            expected: match[1],
            recordDigest: `${algorithm}-${match[1]}`,
          };
        }
      }
    }
  }
  const shasum = release.shasum?.trim().toLowerCase();
  if (shasum && /^[a-f0-9]{40}$/u.test(shasum)) {
    return {
      algorithm: "sha1",
      encoding: "hex",
      expected: shasum,
      recordDigest: `sha1-${shasum}`,
    };
  }
  return null;
}

const makeOpenCodeInstallation = Effect.fn("makeOpenCodeInstallation")(function* (
  options: OpenCodeInstallationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const arch = yield* HostProcess.Architecture;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const basePlatform = resolveBaseOsArch(platform, arch);
  const canInstall = options.resolveRelease !== undefined || basePlatform !== null;
  const managedDirectory = path.join(options.baseDir, "tools", "opencode");
  const activePath = path.join(managedDirectory, "active.json");
  const executableName = platform === "win32" ? "opencode.exe" : "opencode";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let latestRelease: OpenCodeReleaseAsset | null = null;
  let latestCheckedAt: number | null = null;

  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    executablePath: null,
    canRemove: false,
    message: null,
  });

  const runCommand = Effect.fn("OpenCodeInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    commandEnv?: NodeJS.ProcessEnv,
    options?: { readonly allowNonZero?: boolean; readonly includeStderr?: boolean },
  ) {
    const resolved = yield* resolveSpawnCommand(
      command,
      args,
      commandEnv ? { env: commandEnv } : {},
    ).pipe(Effect.provideService(HostProcess.Platform, platform));
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        shell: resolved.shell,
        ...(commandEnv ? { env: commandEnv, extendEnv: false } : {}),
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        options?.includeStderr
          ? child.stderr.pipe(Stream.decodeText(), Stream.mkString)
          : child.stderr.pipe(Stream.runDrain, Effect.as("")),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0 && options?.allowNonZero !== true) {
      return yield* installationError(
        "verify",
        "Could not unpack or start the downloaded OpenCode package.",
      );
    }
    return options?.includeStderr ? `${stdout}\n${stderr}` : stdout;
  }, Effect.scoped);

  const detectTarget = Effect.fn("OpenCodeInstallation.detectTarget")(function* () {
    if (basePlatform === null) return null;
    const { os, arch: targetArch } = basePlatform;
    let isMusl = false;
    if (os === "linux") {
      const muslLoader =
        targetArch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1";
      if (
        (yield* fs.exists("/etc/alpine-release").pipe(Effect.orElseSucceed(() => false))) ||
        (yield* fs.exists(muslLoader).pipe(Effect.orElseSucceed(() => false)))
      ) {
        isMusl = true;
      } else {
        // On musl distros, `ldd --version` prints to stderr and exits non-zero.
        const lddOutput = yield* runCommand("ldd", ["--version"], undefined, {
          allowNonZero: true,
          includeStderr: true,
        }).pipe(
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => ""),
        );
        if (/musl/iu.test(lddOutput)) isMusl = true;
      }
    }
    let needsBaseline = false;
    if (targetArch === "x64") {
      if (os === "linux") {
        const cpuinfo = yield* fs
          .readFileString("/proc/cpuinfo")
          .pipe(Effect.orElseSucceed(() => ""));
        if (cpuinfo.length > 0 && !/\bavx2\b/iu.test(cpuinfo)) {
          needsBaseline = true;
        }
      } else if (os === "darwin") {
        const avx2 = yield* runCommand("sysctl", ["-n", "hw.optional.avx2_0"]).pipe(
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => "1"),
        );
        if (avx2.trim() !== "1") needsBaseline = true;
      }
    }
    let target = `${os}-${targetArch}`;
    if (needsBaseline) target = `${target}-baseline`;
    if (isMusl) target = `${target}-musl`;
    return target;
  });

  const lookupLatestRelease = Effect.fn("OpenCodeInstallation.lookupLatestRelease")(function* () {
    if (options.resolveRelease) return yield* options.resolveRelease();
    const target = yield* detectTarget();
    if (target === null) return null;
    const latestResp = yield* http
      .execute(HttpClientRequest.get(LATEST_CLI_METADATA_URL))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const metadata = yield* latestResp.json.pipe(Effect.flatMap(decodeLatestCliMetadata));
    const packageId = metadata.metadata?.package ?? metadata.package ?? "@opencode/cli";
    if (packageId !== "@opencode/cli") {
      return yield* installationError(
        "resolve",
        "The OpenCode release metadata returned an unexpected package name.",
      );
    }
    if ((parseSemver(metadata.version)?.major ?? 0) < 2) {
      return yield* installationError(
        "resolve",
        "The OpenCode release metadata did not report an OpenCode 2 release.",
      );
    }
    const packageScope = "@opencode";
    const packageName = `${packageScope}/cli-${target}`;
    const registryUrl = `${NPM_REGISTRY_ORIGIN}/${encodeURIComponent(packageScope)}%2fcli-${target}/${metadata.version}`;
    const pkgResp = yield* http
      .execute(HttpClientRequest.get(registryUrl))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const pkg = yield* pkgResp.json.pipe(Effect.flatMap(decodeNpmPackageVersion));
    if (pkg.version !== metadata.version) {
      return yield* installationError(
        "resolve",
        "The OpenCode registry package version did not match the requested release.",
      );
    }
    const tarballUrl = URL.parse(pkg.dist.tarball);
    if (tarballUrl === null || tarballUrl.origin !== NPM_REGISTRY_ORIGIN) {
      return yield* installationError(
        "resolve",
        "The OpenCode release metadata returned an unexpected package URL.",
      );
    }
    return {
      version: metadata.version,
      target,
      packageName,
      url: pkg.dist.tarball,
      integrity: pkg.dist.integrity ?? null,
      shasum: pkg.dist.shasum ?? null,
    } satisfies OpenCodeReleaseAsset;
  });

  const readRecord = Effect.fn("OpenCodeInstallation.readRecord")(function* <A>(
    file: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(file);
    if (info.type !== "File" || Number(info.size) > 8192) {
      return yield* installationError(
        "resolve",
        "The managed OpenCode installation record is invalid. Reinstall OpenCode.",
      );
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(file),
    );
  });

  const verifyBinaryFile = Effect.fn("OpenCodeInstallation.verifyBinaryFile")(function* (
    filePath: string,
  ) {
    const info = yield* fs.stat(filePath);
    if (
      info.type !== "File" ||
      Number(info.size) === 0 ||
      (platform !== "win32" && (info.mode & 0o111) === 0)
    ) {
      return yield* installationError(
        "verify",
        "The managed OpenCode executable is incomplete. Reinstall OpenCode.",
      );
    }
    return filePath;
  });

  const activeDirectoryName = (active: typeof ActiveRelease.Type) =>
    active.directory ?? active.version;

  const isInsideDirectory = (candidate: string, directory: string) =>
    platform === "win32"
      ? candidate.toLowerCase() === directory.toLowerCase() ||
        candidate.toLowerCase().startsWith(`${directory.toLowerCase()}${path.sep}`)
      : candidate === directory || candidate.startsWith(`${directory}${path.sep}`);

  // Retain both normalized configured paths (after `~` expansion) and their resolved targets so
  // symlinks inside managed releases pointing outside and external symlinks pointing in are both protected.
  const resolveCanonicalPaths = (paths: ReadonlyArray<string>) =>
    Effect.forEach(paths, (rawBinary) =>
      Effect.gen(function* () {
        const trimmed = rawBinary.trim();
        if (!trimmed) return [] as ReadonlyArray<string>;
        const expanded = expandHomePath(trimmed, homeDirectory);
        const normalized = path.resolve(expanded);
        const real = yield* fs.realPath(expanded).pipe(Effect.option);
        return Option.isSome(real) && real.value !== normalized
          ? [normalized, real.value]
          : [normalized];
      }),
    ).pipe(Effect.map((lists) => lists.flat()));

  const releaseDirectoryForBinary = Effect.fn("OpenCodeInstallation.releaseDirectoryForBinary")(
    function* (binaryPath: string) {
      const trimmed = binaryPath.trim();
      if (!trimmed) return { status: "external" as const };
      const expanded = expandHomePath(trimmed, homeDirectory);
      const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
      const realBase = Option.isSome(realManaged)
        ? Option.none<string>()
        : yield* fs.realPath(options.baseDir).pipe(Effect.option);
      const roots = [
        path.resolve(managedDirectory),
        ...(Option.isSome(realManaged)
          ? [realManaged.value]
          : Option.isSome(realBase)
            ? [path.join(realBase.value, "tools", "opencode")]
            : []),
      ];
      const candidates = [
        path.resolve(expanded),
        ...Option.match(yield* fs.realPath(expanded).pipe(Effect.option), {
          onNone: () => [],
          onSome: (real) => [real],
        }),
      ];
      for (const root of roots) {
        const prefix = `${root}${path.sep}`;
        for (const candidate of candidates) {
          const matches =
            platform === "win32"
              ? candidate.toLowerCase().startsWith(prefix.toLowerCase())
              : candidate.startsWith(prefix);
          if (!matches) continue;
          const relative = candidate.slice(prefix.length);
          const releaseEntry = relative.split(path.sep)[0];
          if (!releaseEntry) continue;
          if (Option.isNone(yield* decodeReleaseDirectory(releaseEntry).pipe(Effect.option))) {
            continue;
          }
          const dir = path.join(managedDirectory, releaseEntry);
          const realDir = yield* fs.realPath(dir).pipe(Effect.option);
          const binaryExists = yield* fs.exists(expanded).pipe(Effect.orElseSucceed(() => false));
          if (Option.isNone(realDir) || !binaryExists) {
            return { status: "missing" as const };
          }
          return { status: "managed" as const, releaseDir: realDir.value };
        }
      }
      return { status: "external" as const };
    },
  );

  const completedRelease = Effect.fn("OpenCodeInstallation.completedRelease")(function* (
    version: string,
    directoryName: string = version,
  ) {
    yield* decodeVersion(version);
    yield* decodeReleaseDirectory(directoryName);
    const directory = path.join(managedDirectory, directoryName);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version) {
      return yield* installationError(
        "resolve",
        "The managed OpenCode installation record has the wrong version.",
      );
    }
    const executablePath = yield* verifyBinaryFile(path.join(directory, "bin", executableName));
    return { executablePath, version, directoryName, directory, record };
  });

  const resolveManaged = Effect.fn("OpenCodeInstallation.resolveManaged")(function* () {
    let active = yield* readRecord(activePath, ActiveRelease);
    for (let attempt = 0; attempt < 3; attempt++) {
      const resolved = yield* Effect.exit(
        completedRelease(active.version, activeDirectoryName(active)),
      );
      if (Exit.isSuccess(resolved)) return resolved.value;
      if (Cause.hasInterrupts(resolved.cause)) {
        return yield* Effect.failCause(resolved.cause);
      }
      const latest = yield* readRecord(activePath, ActiveRelease).pipe(Effect.option);
      if (
        Option.isNone(latest) ||
        (latest.value.version === active.version &&
          activeDirectoryName(latest.value) === activeDirectoryName(active))
      ) {
        return yield* Effect.failCause(resolved.cause);
      }
      active = latest.value;
    }
    return yield* completedRelease(active.version, activeDirectoryName(active));
  });

  const probeLocalBinary = Effect.fn("OpenCodeInstallation.probeLocalBinary")(function* (
    env: NodeJS.ProcessEnv,
    binaryPath = "opencode",
  ) {
    const command = expandHomePath(binaryPath.trim() || "opencode", homeDirectory);
    const isExplicitPath =
      command.includes("/") || (platform === "win32" && command.includes("\\"));
    const resolved = yield* (
      isExplicitPath
        ? resolveCommandPath(command, { env })
        : resolveCommandPaths(command, { env, until: () => true }).pipe(
            Effect.map((matches) => matches[0] ?? null),
          )
    ).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.option,
    );
    if (Option.isNone(resolved)) {
      return { status: "unknown" as const };
    }
    const executablePath = resolved.value;
    if (executablePath === null) {
      return { status: "absent" as const };
    }
    const realExecutableResult = yield* fs.realPath(executablePath).pipe(Effect.option);
    if (Option.isNone(realExecutableResult)) {
      return { status: "unknown" as const };
    }
    const realExecutablePath = realExecutableResult.value;
    const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
    const managedRoots = [
      path.resolve(managedDirectory),
      ...(Option.isSome(realManaged) ? [realManaged.value] : []),
    ];
    if (
      managedRoots.some(
        (root) =>
          isInsideDirectory(path.resolve(executablePath), root) ||
          isInsideDirectory(realExecutablePath, root),
      )
    ) {
      return { status: "absent" as const };
    }
    const versionOutput = yield* runCommand(executablePath, ["--version"], env).pipe(
      Effect.timeout("5 seconds"),
      Effect.catchDefect(() =>
        Effect.fail(installationError("verify", "OpenCode executable failed to start.")),
      ),
      Effect.option,
    );
    if (Option.isNone(versionOutput)) {
      return { status: "unknown" as const };
    }
    const version = parseVersionFromOutput(versionOutput.value);
    if (version === null) {
      return { status: "unknown" as const };
    }
    const major = parseSemver(version)?.major;
    if (major === undefined) {
      return { status: "unknown" as const };
    }
    return {
      status: major >= 2 ? ("v2" as const) : ("v1" as const),
      executablePath,
      version,
    };
  });

  const probeLocalGeneration = (
    env: NodeJS.ProcessEnv,
    binaryPath?: string,
  ): Effect.Effect<OpenCodeLocalGeneration> =>
    probeLocalBinary(env, binaryPath).pipe(Effect.map((probed) => probed.status));

  const resolveLocal = Effect.fn("OpenCodeInstallation.resolveLocal")(function* () {
    const probed = yield* probeLocalBinary(environment);
    if (probed.status !== "v2") return null;
    return { executablePath: probed.executablePath, version: probed.version };
  });

  // Return only T3's managed binary so the driver resolves `opencode` through each instance's PATH otherwise.
  const resolveBinaryPath: Effect.Effect<string | null> = resolveManaged().pipe(
    Effect.map((managed) => managed.executablePath),
    Effect.orElseSucceed(() => null),
  );

  const reuseLocal = Effect.fn("OpenCodeInstallation.reuseLocal")(function* () {
    const local = yield* resolveLocal();
    if (local === null) return false;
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

  const validate =
    options.validate ??
    Effect.fn("OpenCodeInstallation.validate")(
      function* (executablePath: string, expectedVersion: string) {
        const output = yield* runCommand(executablePath, ["--version"]).pipe(
          Effect.timeoutOrElse({
            duration: VALIDATION_TIMEOUT,
            orElse: () =>
              Effect.fail(
                installationError("verify", "OpenCode verification timed out. Retry installation."),
              ),
          }),
        );
        const reported = parseVersionFromOutput(output);
        if (
          reported === null ||
          (parseSemver(reported)?.major ?? 0) < 2 ||
          reported !== expectedVersion
        ) {
          return yield* installationError(
            "verify",
            `The downloaded OpenCode binary reported ${reported ?? "an unreadable version"} (expected ${expectedVersion}).`,
          );
        }
      },
      Effect.mapError(wrapFailure("verify", "The downloaded OpenCode binary could not start.")),
    );

  const pruneInactiveReleasesUnlocked = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    const activeDir = activeDirectoryName(active);
    const protectedBinaryPaths = options.protectedBinaryPaths
      ? yield* options.protectedBinaryPaths
      : [];
    const protectedCandidates =
      protectedBinaryPaths.length > 0 ? yield* resolveCanonicalPaths(protectedBinaryPaths) : [];
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (
        entry === activeDir ||
        Option.isNone(yield* decodeReleaseDirectory(entry).pipe(Effect.option))
      ) {
        continue;
      }
      const entryDirectory = path.join(managedDirectory, entry);
      const normalizedEntryDirectory = path.resolve(entryDirectory);
      const realEntryDirectory = yield* fs
        .realPath(entryDirectory)
        .pipe(Effect.orElseSucceed(() => normalizedEntryDirectory));
      if (
        (leases.get(realEntryDirectory) ?? 0) > 0 ||
        (leases.get(normalizedEntryDirectory) ?? 0) > 0
      ) {
        continue;
      }
      if (
        protectedCandidates.some(
          (candidate) =>
            isInsideDirectory(candidate, normalizedEntryDirectory) ||
            isInsideDirectory(candidate, realEntryDirectory),
        )
      ) {
        continue;
      }
      yield* fs.remove(entryDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }).pipe(Effect.ignore);

  const pruneInactiveReleases = pruneInactiveReleasesUnlocked.pipe(
    gate.withPermitsIfAvailable(1),
    Effect.asVoid,
  );

  const acquireLease = (binaryPath: string): Effect.Effect<boolean, never, Scope.Scope> =>
    Effect.acquireRelease(
      gate.withPermit(
        Effect.gen(function* () {
          const target = yield* releaseDirectoryForBinary(binaryPath);
          if (target.status === "missing") {
            return { leased: false, releaseDir: null as string | null };
          }
          if (target.status === "managed") {
            leases.set(target.releaseDir, (leases.get(target.releaseDir) ?? 0) + 1);
            return { leased: true, releaseDir: target.releaseDir };
          }
          return { leased: true, releaseDir: null as string | null };
        }),
      ),
      ({ releaseDir }) =>
        releaseDir === null
          ? Effect.void
          : gate
              .withPermit(
                Effect.gen(function* () {
                  const remaining = (leases.get(releaseDir) ?? 1) - 1;
                  if (remaining > 0) {
                    leases.set(releaseDir, remaining);
                    return false;
                  }
                  leases.delete(releaseDir);
                  return true;
                }),
              )
              .pipe(
                Effect.flatMap((droppedToZero) =>
                  droppedToZero
                    ? Effect.forkIn(pruneInactiveReleases, serviceScope).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
    ).pipe(Effect.map(({ leased }) => leased));

  const checkForUpdate = updateCheckGate
    .withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (latestCheckedAt === null || now - latestCheckedAt >= UPDATE_CHECK_INTERVAL_MS) {
          latestCheckedAt = now;
          latestRelease = yield* lookupLatestRelease().pipe(
            Effect.timeout(UPDATE_CHECK_TIMEOUT),
            Effect.orElseSucceed(() => latestRelease),
          );
        }
        yield* SubscriptionRef.update(state, (current) => {
          if (isRunning(current)) return current;
          const offered =
            latestRelease !== null &&
            (current.installedVersion === null ||
              compareSemverVersions(latestRelease.version, current.installedVersion) > 0)
              ? latestRelease.version
              : current.installedVersion;
          return { ...current, version: offered };
        });
      }),
    )
    .pipe(Effect.ignore);

  const install = Effect.fn("OpenCodeInstallation.install")(
    function* (release: OpenCodeReleaseAsset) {
      yield* decodeVersion(release.version);
      if ((parseSemver(release.version)?.major ?? 0) < 2) {
        return yield* installationError(
          "resolve",
          "Managed installation only supports OpenCode 2 releases.",
        );
      }
      const digestSpec = resolveDigestSpec(release);
      if (digestSpec === null) {
        return yield* installationError(
          "download",
          "The OpenCode release metadata is missing a supported integrity digest.",
        );
      }
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));

      const expectedDigest = digestSpec.recordDigest;

      const activateUnlocked = Effect.fn("OpenCodeInstallation.activate")(function* (
        directoryName: string,
      ) {
        const completed = yield* completedRelease(release.version, directoryName);
        const temporary = yield* fs.makeTempDirectoryScoped({
          directory: managedDirectory,
          prefix: ".active-",
        });
        const pointer = path.join(temporary, "active.json");
        yield* fs.writeFileString(
          pointer,
          yield* encodeActive(
            directoryName === release.version
              ? { version: release.version }
              : { version: release.version, directory: directoryName },
          ),
          {
            mode: 0o600,
            flag: "wx",
          },
        );
        yield* fs.rename(pointer, activePath);
        yield* pruneInactiveReleasesUnlocked;
        yield* SubscriptionRef.update(
          state,
          (current) =>
            ({
              ...current,
              phase: "succeeded",
              source: "managed",
              version: release.version,
              installedVersion: release.version,
              executablePath: completed.executablePath,
              message: null,
            }) satisfies ProviderInstallState,
        );
      }, Effect.scoped);

      const currentActive = yield* readRecord(activePath, ActiveRelease).pipe(Effect.option);
      const reuseCandidates = new Set<string>([
        ...(Option.isSome(currentActive) && currentActive.value.version === release.version
          ? [activeDirectoryName(currentActive.value)]
          : []),
        release.version,
      ]);
      for (const candidateDir of reuseCandidates) {
        if (!(yield* fs.exists(path.join(managedDirectory, candidateDir)))) continue;
        const existing = yield* completedRelease(release.version, candidateDir).pipe(Effect.option);
        if (
          Option.isSome(existing) &&
          existing.value.record.target === release.target &&
          existing.value.record.digest === expectedDigest
        ) {
          const valid = yield* validate(existing.value.executablePath, release.version).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (valid) {
            const activated = yield* gate.withPermit(
              Effect.gen(function* () {
                if (!(yield* fs.exists(path.join(managedDirectory, candidateDir)))) {
                  return false;
                }
                const stillExisting = yield* completedRelease(release.version, candidateDir).pipe(
                  Effect.option,
                );
                if (
                  Option.isNone(stillExisting) ||
                  stillExisting.value.record.target !== release.target ||
                  stillExisting.value.record.digest !== expectedDigest
                ) {
                  return false;
                }
                yield* activateUnlocked(candidateDir);
                return true;
              }).pipe(Effect.uninterruptible),
            );
            if (activated) return;
          }
        }
      }

      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(staging, "download.tgz");
      const extracted = path.join(staging, "extracted");
      const runtime = path.join(staging, "runtime");
      const runtimeBin = path.join(runtime, "bin");
      yield* fs.makeDirectory(extracted);
      yield* fs.makeDirectory(runtimeBin, { recursive: true });

      const hash = NodeCrypto.createHash(digestSpec.algorithm);

      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;
      const response = yield* http
        .execute(HttpClientRequest.get(release.url))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const contentLengthHeader = response.headers["content-length"];
      const parsedTotal = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
      if (totalBytes !== null) {
        yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));
      }

      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_ARCHIVE_BYTES) {
              return yield* installationError(
                "download",
                "The OpenCode download exceeded the maximum archive size.",
              );
            }
            hash.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (
              now - lastProgressAt >= 250 ||
              (totalBytes !== null && downloadedBytes === totalBytes)
            ) {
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
              "The OpenCode download timed out. Retry installation.",
              cause,
            ),
        }),
      );

      const computedDigest = hash.digest(digestSpec.encoding);
      if (computedDigest !== digestSpec.expected) {
        return yield* installationError(
          "download",
          "The OpenCode download failed its integrity check. Nothing was installed.",
        );
      }

      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            downloadedBytes,
            phase: "extracting",
            message: "Extracting OpenCode.",
          }) satisfies ProviderInstallState,
      );

      const tarCommand = cliArchiveTarCommand(platform, environment);
      const entries = (yield* runCommand(tarCommand, ["-tzf", archivePath]))
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean);
      const types = (yield* runCommand(tarCommand, ["-tvzf", archivePath]))
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean);
      if (
        entries.length === 0 ||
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
      ) {
        return yield* installationError("extract", "The OpenCode archive contains unsafe entries.");
      }

      yield* runCommand(tarCommand, ["-xzf", archivePath, "-C", extracted]);

      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "verifying",
            message: "Checking OpenCode.",
          }) satisfies ProviderInstallState,
      );

      const extractedBinary = path.join(extracted, "package", "bin", executableName);
      if (!(yield* fs.exists(extractedBinary))) {
        return yield* installationError(
          "extract",
          `The OpenCode archive did not contain package/bin/${executableName}.`,
        );
      }
      const targetBinary = path.join(runtimeBin, executableName);
      yield* fs.rename(extractedBinary, targetBinary);
      if (platform !== "win32") {
        yield* fs.chmod(targetBinary, 0o755);
      }
      yield* verifyBinaryFile(targetBinary);
      yield* validate(targetBinary, release.version);

      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeRecord({
          version: release.version,
          target: release.target,
          digest: expectedDigest,
        }),
        { flag: "wx", mode: 0o600 },
      );

      // Stage replacements into a fresh directory so an existing active release stays usable until activation.
      yield* gate.withPermit(
        Effect.gen(function* () {
          const defaultDestination = path.join(managedDirectory, release.version);
          const destinationName = (yield* fs.exists(defaultDestination))
            ? `${release.version}-${Hex.encode(yield* random.randomBytes(8))}`
            : release.version;
          const destination = path.join(managedDirectory, destinationName);

          const renameRuntime = fs.rename(runtime, destination);
          yield* platform === "win32"
            ? renameRuntime.pipe(
                Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }),
              )
            : renameRuntime;
          yield* activateUnlocked(destinationName);
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.scoped,
    Effect.catchTags({
      HttpClientError: (cause) => {
        const httpStatus =
          cause.reason._tag === "StatusCodeError" ? cause.reason.response.status : undefined;
        return new OpenCodeInstallationError({
          operation: "download",
          detail:
            httpStatus === undefined
              ? "The OpenCode download was interrupted. Check your internet connection, then retry installation."
              : `The OpenCode download server returned HTTP ${httpStatus}. Try again later.`,
          cause,
        });
      },
    }),
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install OpenCode. Check disk space and directory access, then try again.",
      ),
    ),
  );

  const startWithGuard = (
    beforeAdmit?: (hasManagedBinary: boolean) => Effect.Effect<void, OpenCodeInstallationError>,
  ) =>
    gate
      .withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (isRunning(current)) return current;
          if (!canInstall) {
            return yield* installationError(
              "start",
              `OpenCode does not publish a standalone binary for ${platform}-${arch}. Set a custom binary path or install manually.`,
            );
          }
          if (beforeAdmit) {
            const hasManagedBinary = (yield* resolveBinaryPath) !== null;
            yield* beforeAdmit(hasManagedBinary);
          }
          return yield* Effect.gen(function* () {
            const operationId = yield* random.uuidV4();
            const next: ProviderInstallState = {
              ...current,
              operationId,
              phase: "downloading",
              downloadedBytes: 0,
              totalBytes: null,
              message: "Downloading OpenCode.",
            };
            yield* SubscriptionRef.set(state, next);

            const work = Effect.gen(function* () {
              const release = yield* lookupLatestRelease().pipe(
                Effect.mapError(
                  wrapFailure("resolve", "Could not look up the latest OpenCode release."),
                ),
              );
              if (release === null) {
                return yield* installationError(
                  "start",
                  `OpenCode does not publish a standalone binary for ${platform}-${arch}.`,
                );
              }
              latestRelease = release;
              latestCheckedAt = yield* Clock.currentTimeMillis;
              yield* SubscriptionRef.update(state, (value) => ({
                ...value,
                version: release.version,
              }));
              yield* install(release);
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit)
                  ? SubscriptionRef.update(state, (value) => {
                      if (value.operationId !== operationId || value.phase === "succeeded") {
                        return value;
                      }
                      const error = Cause.findErrorOption(exit.cause);
                      const cancelled = Cause.hasInterruptsOnly(exit.cause);
                      return {
                        ...value,
                        phase: cancelled ? "cancelled" : "failed",
                        message: cancelled
                          ? "Installation cancelled. The previous runtime is unchanged."
                          : Option.isSome(error)
                            ? error.value.detail
                            : "Could not finish the OpenCode installation. Check disk space and directory access.",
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
          }).pipe(Effect.uninterruptible);
        }),
      )
      .pipe(Effect.mapError(wrapFailure("start", "Could not start the OpenCode installation.")));

  const start = startWithGuard();

  const cancel = Effect.fn("OpenCodeInstallation.cancel")(function* (operationId: string) {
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

  const remove = Effect.fn("OpenCodeInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop active OpenCode sessions and installations before removing the managed runtime.",
            );
          }
          const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
          const managedRoots = [
            path.resolve(managedDirectory),
            ...(Option.isSome(realManaged) ? [realManaged.value] : []),
          ];
          if (Option.isSome(realManaged) || (yield* fs.exists(managedDirectory))) {
            const protectedCandidates = yield* resolveCanonicalPaths(protectedBinaryPaths);
            if (
              protectedCandidates.some((candidate) =>
                managedRoots.some((root) => isInsideDirectory(candidate, root)),
              )
            ) {
              return yield* installationError(
                "remove",
                "A provider instance uses a custom path inside managed OpenCode. Clear that path before removing it.",
              );
            }
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                operationId: null,
                phase: "idle",
                downloadedBytes: 0,
                totalBytes: null,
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
        "Could not remove the managed OpenCode runtime. Check for open processes and try again.",
      ),
    ),
  );

  // Hydrate initial state on startup.
  yield* Effect.gen(function* () {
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
      const remaining = yield* fs.readDirectory(managedDirectory).pipe(Effect.option);
      canRemove = Option.isNone(remaining) || remaining.value.length > 0;
    }
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
    if (yield* fs.exists(activePath)) {
      const managed = yield* resolveManaged();
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "succeeded",
            version: managed.version,
            installedVersion: managed.version,
            executablePath: managed.executablePath,
            source: "managed",
          }) satisfies ProviderInstallState,
      );
      return;
    }
    yield* reuseLocal();
  }).pipe(
    Effect.catch(() =>
      SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "failed",
            message: "The managed OpenCode runtime is incomplete. Remove it and reinstall.",
          }) satisfies ProviderInstallState,
      ),
    ),
  );

  if (!isRunning(yield* SubscriptionRef.get(state))) yield* pruneInactiveReleases;

  return OpenCodeInstallation.of({
    managedDirectory,
    canInstall,
    resolveBinaryPath,
    acquireLease,
    probeLocalGeneration,
    start,
    startWithGuard,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
