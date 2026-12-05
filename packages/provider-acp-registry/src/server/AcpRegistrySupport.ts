import {
  ACP_REGISTRY_MAX_AGENTS,
  AcpRegistryOperationError,
  AcpRegistryOperationErrorReason,
  TrimmedNonEmptyString,
  type AcpRegistryManagedBinaryUninstallInput,
  type AcpRegistryManagedBinaryUninstallResult,
  type AcpRegistryPrepareInput,
  type AcpRegistryPrepareResult,
  type AcpRegistrySearchInput,
  type AcpRegistrySearchResult,
  type AcpRegistryDistribution as AcpRegistryDistributionKind,
} from "@t3tools/contracts";
import type { AcpRegistryDistributionPreference } from "../settings.ts";
import type { AcpRegistrySettings } from "../settings.ts";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  mergePathEntries,
  resolveSpawnCommand,
  SpawnExecutableResolution,
} from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { sha256 } from "@noble/hashes/sha2";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
// Install errors become the provider status message; npm and uv print the actionable error last.
const MAX_COMMAND_ERROR_TAIL_CHARS = 1_000;
// Archive listings can exceed the output of package-manager commands.
const MAX_ARCHIVE_LISTING_BYTES = 64 * 1024 * 1024;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
// Older clients omit the limit and validate responses against a 20-agent cap.
const DEFAULT_SEARCH_LIMIT = 20;
const REGISTRY_REQUEST_TIMEOUT = "30 seconds";
// Searches reuse an index fetched this recently; prepare always fetches the latest.
const REGISTRY_SEARCH_MAX_AGE_MS = 5 * 60 * 1_000;
const ARCHIVE_REQUEST_TIMEOUT = "20 minutes";
const PACKAGE_INSTALL_TIMEOUT = "20 minutes";
const PACKAGE_QUERY_TIMEOUT = "30 seconds";
// Allow one download and its package-manager validation queries to finish.
const NPM_INSTALL_LOCK_TIMEOUT = "25 minutes";
const NPM_INSTALL_LOCK_RETRY_DELAY = "500 millis";

const BoundedAgentId = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/u),
);
const BoundedName = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
// Versions become install directory names, so "." and ".." must not decode.
const BoundedVersion = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u),
);
const BoundedDescription = Schema.String.check(Schema.isMaxLength(1_024));
const BoundedMetadata = Schema.String.check(Schema.isMaxLength(256));
const BoundedArgument = Schema.String.check(Schema.isMaxLength(1_024));
const PackageCommandName = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/iu),
);
const isPackageCommandName = Schema.is(PackageCommandName);
const EXACT_RUNNER_VERSION = "v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
const EXACT_NPX_PACKAGE = new RegExp(
  `^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${EXACT_RUNNER_VERSION}$`,
  "iu",
);
const EXACT_UVX_PACKAGE = new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${EXACT_RUNNER_VERSION}$`, "iu");
const NpxPackage = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.makeFilter(
    (value) =>
      EXACT_NPX_PACKAGE.test(value) || "ACP Registry npx packages must include an exact version.",
  ),
);
const UvxPackage = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.makeFilter(
    (value) =>
      EXACT_UVX_PACKAGE.test(value) || "ACP Registry uvx packages must include an exact version.",
  ),
);
const HttpsUrl = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "https:" && url.username.length === 0 && url.password.length === 0) ||
        "ACP Registry URLs must use HTTPS without embedded credentials."
      );
    } catch {
      return "ACP Registry URLs must be valid absolute URLs.";
    }
  }),
);

const AcpRegistryPackageDistributionFields = {
  args: Schema.optionalKey(Schema.Array(BoundedArgument).check(Schema.isMaxLength(64))),
  env: Schema.optionalKey(Schema.Record(BoundedMetadata, BoundedArgument)),
} as const;
const AcpRegistryNpxDistribution = Schema.Struct({
  package: NpxPackage,
  ...AcpRegistryPackageDistributionFields,
});
const AcpRegistryUvxDistribution = Schema.Struct({
  package: UvxPackage,
  ...AcpRegistryPackageDistributionFields,
});

const AcpRegistryBinaryTarget = Schema.Struct({
  archive: HttpsUrl,
  cmd: BoundedArgument,
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/iu))),
  args: Schema.optionalKey(Schema.Array(BoundedArgument).check(Schema.isMaxLength(64))),
  env: Schema.optionalKey(Schema.Record(BoundedMetadata, BoundedArgument)),
});

const AcpRegistryAgent = Schema.Struct({
  id: BoundedAgentId,
  name: BoundedName,
  version: BoundedVersion,
  description: BoundedDescription,
  authors: Schema.optionalKey(Schema.Array(BoundedMetadata).check(Schema.isMaxLength(16))),
  license: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  website: Schema.optionalKey(HttpsUrl),
  repository: Schema.optionalKey(HttpsUrl),
  icon: Schema.optionalKey(HttpsUrl),
  distribution: Schema.Struct({
    binary: Schema.optionalKey(Schema.Record(Schema.String, AcpRegistryBinaryTarget)),
    npx: Schema.optionalKey(AcpRegistryNpxDistribution),
    uvx: Schema.optionalKey(AcpRegistryUvxDistribution),
  }),
});
export type AcpRegistryAgent = typeof AcpRegistryAgent.Type;

const NpmPackageManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  bin: Schema.Union([BoundedArgument, Schema.Record(PackageCommandName, BoundedArgument)]),
});

const AcpRegistryPackageInstallReceipt = Schema.Struct({
  agentId: BoundedAgentId,
  agentVersion: BoundedVersion,
  distribution: Schema.Literals(["npx", "uvx"]),
  packageSpec: Schema.String,
  managerPath: Schema.String,
  binDirectory: Schema.String,
  executablePath: Schema.String,
  packageRoot: Schema.optional(Schema.String),
  packageVersion: Schema.optional(Schema.String),
});
type AcpRegistryPackageInstallReceipt = typeof AcpRegistryPackageInstallReceipt.Type;

const AcpRegistryIndexEnvelope = Schema.Struct({
  version: BoundedVersion,
  agents: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(ACP_REGISTRY_MAX_AGENTS)),
});
export interface AcpRegistryIndex {
  readonly version: string;
  readonly agents: ReadonlyArray<AcpRegistryAgent>;
}

const decodeRegistryIndexEnvelope = Schema.decodeUnknownEffect(AcpRegistryIndexEnvelope);
const decodeRegistryAgent = Schema.decodeUnknownOption(AcpRegistryAgent);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeNpmPackageManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(NpmPackageManifest),
);
const decodePackageInstallReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(AcpRegistryPackageInstallReceipt),
);
const encodePackageInstallReceipt = Schema.encodeSync(
  Schema.fromJsonString(AcpRegistryPackageInstallReceipt),
);
const decodeHttpsUrl = Schema.decodeUnknownEffect(HttpsUrl);
const decodeBoundedAgentId = Schema.decodeUnknownEffect(BoundedAgentId);

export const AcpRegistryErrorReason = AcpRegistryOperationErrorReason;
export type AcpRegistryErrorReason = typeof AcpRegistryErrorReason.Type;

export class AcpRegistryError extends Schema.TaggedError<AcpRegistryError>()("AcpRegistryError", {
  reason: AcpRegistryErrorReason,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export function toAcpRegistryOperationError(error: AcpRegistryError): AcpRegistryOperationError {
  return new AcpRegistryOperationError({
    reason: error.reason,
    message: error.detail,
    cause: error,
  });
}

const isAcpRegistryError = Schema.is(AcpRegistryError);

export type AcpRegistryPlatformTarget =
  | "darwin-aarch64"
  | "darwin-x86_64"
  | "linux-aarch64"
  | "linux-x86_64"
  | `linux-${"aarch64" | "x86_64"}-musl`
  | "windows-aarch64"
  | "windows-x86_64";

function resolveAcpRegistryPlatformTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  linuxLibc: "gnu" | "musl" | undefined,
): AcpRegistryPlatformTarget | undefined {
  const os =
    platform === "darwin"
      ? "darwin"
      : platform === "linux"
        ? "linux"
        : platform === "win32"
          ? "windows"
          : undefined;
  const arch = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined;
  const libc = os === "linux" && linuxLibc === "musl" ? "-musl" : "";
  return os && arch ? (`${os}-${arch}${libc}` as AcpRegistryPlatformTarget) : undefined;
}

function resolveAcpRegistryPlatformTargetCandidates(
  platformTarget: AcpRegistryPlatformTarget | undefined,
): ReadonlyArray<AcpRegistryPlatformTarget> {
  if (platformTarget === undefined) return [];
  // Windows 11 ARM can emulate x86_64 binaries when no native build exists.
  if (platformTarget === "windows-aarch64") {
    return ["windows-aarch64", "windows-x86_64"];
  }
  return [platformTarget];
}

interface ExactPackageSpec {
  readonly name: string;
  readonly version: string;
}

function parseNpxPackageSpec(packageSpec: string): ExactPackageSpec {
  const separator = packageSpec.lastIndexOf("@");
  return {
    name: packageSpec.slice(0, separator),
    version: packageSpec.slice(separator + 1).replace(/^v/iu, ""),
  };
}

function parseUvxPackageSpec(packageSpec: string): ExactPackageSpec {
  const equalsSeparator = packageSpec.lastIndexOf("==");
  const separator = equalsSeparator >= 0 ? equalsSeparator : packageSpec.lastIndexOf("@");
  const separatorLength = equalsSeparator >= 0 ? 2 : 1;
  return {
    name: packageSpec.slice(0, separator),
    version: packageSpec.slice(separator + separatorLength).replace(/^v/iu, ""),
  };
}

function packageManagerFor(distribution: AcpRegistryDistributionKind): "npm" | "uv" | undefined {
  return distribution === "npx" ? "npm" : distribution === "uvx" ? "uv" : undefined;
}

function packageCommandCandidates(
  agent: AcpRegistryAgent,
  packageName: string,
): ReadonlyArray<string> {
  const unscopedPackageName = packageName.split("/").pop() ?? packageName;
  return Array.from(
    new Set(
      [agent.id, unscopedPackageName, unscopedPackageName.replace(/-acp$/u, "")].filter(
        isPackageCommandName,
      ),
    ),
  );
}

function readEnvironmentPath(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return environment.PATH;
  return (
    environment.PATH ??
    Object.entries(environment).find(([key]) => key.toLowerCase() === "path")?.[1]
  );
}

// Windows env keys are case-insensitive, and an inherited NPM_CONFIG_PREFIX would win over ours.
function withoutNpmPrefix(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return environment;
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => key.toLowerCase() !== "npm_config_prefix"),
  );
}

function withPreferredPath(
  environment: NodeJS.ProcessEnv,
  directory: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    PATH: mergePathEntries(directory, readEnvironmentPath(environment, platform), platform),
  };
}

const supportsStableNpmTerminalPath = (platform: NodeJS.Platform) =>
  platform === "darwin" || platform === "linux";

const npmTerminalBinDirectory = (path: Path.Path, toolsDir: string, agentId: string) =>
  path.join(toolsDir, agentId, ".npm-terminal-bin");

// The terminal link targets `<version>/npm/bin` relative to the agent directory.
const parseNpmTerminalBinVersion = (linkTarget: string, separator: string) => {
  const [version, npm, bin, ...rest] = linkTarget.split(separator);
  if (
    rest.length > 0 ||
    version === undefined ||
    version === "" ||
    version === "." ||
    version === ".." ||
    npm !== "npm" ||
    bin !== "bin"
  ) {
    return undefined;
  }
  try {
    return decodeURIComponent(version);
  } catch {
    return undefined;
  }
};

export const acpRegistryManagedBinaryDirectories = Effect.fn("acpRegistryManagedBinaryDirectories")(
  function* (input: {
    readonly cacheDir: string;
    readonly toolsDir: string;
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
  }): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libc = input.platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
    const target = resolveAcpRegistryPlatformTarget(input.platform, input.architecture, libc);
    const registryDirectory = path.join(input.cacheDir, "acp-registry");
    const installsDirectory = input.toolsDir;
    const packageReceiptsDirectory = path.join(registryDirectory, "package-installs");
    const listDirectories = (directory: string) =>
      fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): Array<string> => []));
    const directories: Array<string> = [];

    for (const receiptFile of (yield* listDirectories(packageReceiptsDirectory)).toSorted()) {
      const receipt = yield* fileSystem
        .readFileString(path.join(packageReceiptsDirectory, receiptFile))
        .pipe(
          Effect.map(decodePackageInstallReceipt),
          Effect.orElseSucceed(() => Option.none()),
        );
      if (
        Option.isSome(receipt) &&
        receipt.value.binDirectory ===
          path.join(
            installsDirectory,
            receipt.value.agentId,
            encodeURIComponent(receipt.value.agentVersion),
            receipt.value.distribution === "npx" ? "npm" : "python",
            ...(receipt.value.distribution === "npx" && input.platform === "win32" ? [] : ["bin"]),
          ) &&
        path.dirname(receipt.value.executablePath) === receipt.value.binDirectory &&
        (yield* fileSystem
          .exists(receipt.value.executablePath)
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        if (receipt.value.distribution === "npx" && supportsStableNpmTerminalPath(input.platform)) {
          const stableBin = npmTerminalBinDirectory(path, installsDirectory, receipt.value.agentId);
          const agentRoot = path.dirname(stableBin);
          // Initialize older receipts without replacing a link published by an installer.
          yield* fileSystem
            .symlink(path.relative(agentRoot, receipt.value.binDirectory), stableBin)
            .pipe(Effect.ignore);
          const link = yield* fileSystem.readLink(stableBin).pipe(Effect.option);
          if (
            Option.isSome(link) &&
            parseNpmTerminalBinVersion(link.value, path.sep) !== undefined &&
            (yield* fileSystem
              .exists(path.join(stableBin, path.basename(receipt.value.executablePath)))
              .pipe(Effect.orElseSucceed(() => false)))
          ) {
            directories.push(stableBin);
          } else {
            directories.push(receipt.value.binDirectory);
          }
        } else {
          directories.push(receipt.value.binDirectory);
        }
      }
    }

    if (target === undefined) return Array.from(new Set(directories));
    const cachedAgents = yield* fileSystem
      .readFileString(path.join(registryDirectory, "registry.json"))
      .pipe(
        Effect.flatMap(decodeJson),
        Effect.flatMap(decodeRegistryIndexEnvelope),
        Effect.map((envelope) =>
          envelope.agents.flatMap((candidate) => {
            const decoded = decodeRegistryAgent(candidate);
            return Option.isSome(decoded) ? [decoded.value] : [];
          }),
        ),
        Effect.orElseSucceed((): ReadonlyArray<AcpRegistryAgent> => []),
      );
    const cachedAgentByInstall = new Map(
      cachedAgents.map(
        (agent) => [`${agent.id}\0${encodeURIComponent(agent.version)}`, agent] as const,
      ),
    );
    for (const agent of (yield* listDirectories(installsDirectory)).toSorted()) {
      const versions = (yield* listDirectories(path.join(installsDirectory, agent))).toSorted(
        (left, right) => right.localeCompare(left, undefined, { numeric: true }),
      );
      for (const version of versions) {
        if (version.startsWith(".")) continue;
        for (const candidateTarget of resolveAcpRegistryPlatformTargetCandidates(target)) {
          const installRoot = path.join(installsDirectory, agent, version, candidateTarget);
          if (yield* fileSystem.exists(installRoot).pipe(Effect.orElseSucceed(() => false))) {
            const binaryTarget = cachedAgentByInstall.get(`${agent}\0${version}`)?.distribution
              .binary?.[candidateTarget];
            const commandSegments =
              binaryTarget === undefined
                ? undefined
                : normalizeRegistryCommandPath(binaryTarget.cmd);
            const directory =
              commandSegments === undefined
                ? installRoot
                : path.join(installRoot, ...commandSegments.slice(0, -1));
            if (yield* fileSystem.exists(directory).pipe(Effect.orElseSucceed(() => false))) {
              directories.push(directory);
            }
          }
        }
      }
    }
    return Array.from(new Set(directories));
  },
);

export interface ResolvedAcpRegistryDistribution {
  readonly kind: AcpRegistryDistributionKind;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly binaryTarget?: typeof AcpRegistryBinaryTarget.Type;
  readonly packageName?: string;
}

export function resolveAcpRegistryDistribution(input: {
  readonly agent: AcpRegistryAgent;
  readonly preference: AcpRegistryDistributionPreference;
  readonly platformTarget: AcpRegistryPlatformTarget | undefined;
  readonly commandOverride?: boolean;
}): ResolvedAcpRegistryDistribution | undefined {
  const { agent, platformTarget } = input;
  const binary = resolveAcpRegistryPlatformTargetCandidates(platformTarget)
    .flatMap((target) => (input.commandOverride ? [target, target.replace("-musl", "")] : [target]))
    .map((candidate) => agent.distribution.binary?.[candidate])
    .find((entry) => entry !== undefined);
  const candidates: ReadonlyArray<AcpRegistryDistributionKind> =
    input.preference === "auto" ? ["binary", "npx", "uvx"] : [input.preference];

  for (const kind of candidates) {
    if (kind === "binary" && binary) {
      return {
        kind,
        args: binary.args ?? [],
        env: binary.env ?? {},
        binaryTarget: binary,
      };
    }
    if (kind === "npx" && agent.distribution.npx) {
      return {
        kind,
        args: agent.distribution.npx.args ?? [],
        env: agent.distribution.npx.env ?? {},
        packageName: agent.distribution.npx.package,
      };
    }
    if (kind === "uvx" && agent.distribution.uvx) {
      return {
        kind,
        args: agent.distribution.uvx.args ?? [],
        env: agent.distribution.uvx.env ?? {},
        packageName: agent.distribution.uvx.package,
      };
    }
  }
  return undefined;
}

export interface ResolvedAcpRegistryAgent {
  readonly agent?: AcpRegistryAgent;
  readonly distribution: AcpRegistryDistributionKind | "local";
  readonly spawn: AcpSessionRuntime.AcpSpawnInput;
}

export type AcpRegistryInspection =
  | { readonly status: "unconfigured" }
  | { readonly status: "not_found"; readonly agentId: string }
  | {
      readonly status: "unsupported";
      readonly agentId: string;
      readonly version: string;
    }
  | {
      readonly status: "missing_runner";
      readonly agentId: string;
      readonly version: string;
      readonly distribution: AcpRegistryDistributionKind;
      readonly runner: string;
    }
  | {
      readonly status: "missing_runner";
      readonly version: null;
      readonly distribution: "local";
    }
  | {
      readonly status: "unprepared";
      readonly agentId: string;
      readonly version: string;
      readonly distribution: "binary";
    }
  | {
      readonly status: "ready";
      readonly agentId: string;
      readonly version: string | null;
      readonly distribution: AcpRegistryDistributionKind | "local";
      readonly launchIdentity?: string;
      readonly documentationUrl?: string;
    };

export class AcpRegistryCatalog extends Context.Service<
  AcpRegistryCatalog,
  {
    readonly search: (
      input: AcpRegistrySearchInput,
    ) => Effect.Effect<AcpRegistrySearchResult, AcpRegistryError>;
    readonly prepare: (
      input: AcpRegistryPrepareInput,
    ) => Effect.Effect<AcpRegistryPrepareResult, AcpRegistryError>;
    readonly refreshIndex: (options?: {
      readonly maxAgeMs?: number;
      readonly failureBackoffMs?: number;
    }) => Effect.Effect<boolean, AcpRegistryError>;
    readonly invalidateIndex: () => Effect.Effect<void>;
    readonly inspect: (
      settings: AcpRegistrySettings,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<AcpRegistryInspection, AcpRegistryError>;
    readonly resolve: (
      settings: AcpRegistrySettings,
      cwd: string,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<ResolvedAcpRegistryAgent, AcpRegistryError, Scope.Scope>;
    readonly uninstallManagedBinary: (
      input: AcpRegistryManagedBinaryUninstallInput,
    ) => Effect.Effect<AcpRegistryManagedBinaryUninstallResult, AcpRegistryError>;
  }
>()("@t3tools/provider-acp-registry/server/AcpRegistrySupport/AcpRegistryCatalog") {}

const layer = (options: AcpRegistryCatalogOptions) =>
  Layer.effect(AcpRegistryCatalog, makeAcpRegistryCatalog(options));

export const layerFromHost = Layer.merge(
  Layer.unwrap(
    Effect.gen(function* () {
      const { paths } = yield* ProviderHost.ProviderHost;
      const path = yield* Path.Path;
      return layer({
        cacheDir: paths.providerStatusCacheDir,
        toolsDir: path.join(paths.baseDir, "tools"),
        // Beside the built-in driver's runtime temp, short for Windows' 260-character path limit.
        runtimeTempDir: path.join(paths.stateDir, "antigravity-tmp", "acp-registry"),
      });
    }),
  ),
  AcpRegistryRuntimeCoordinator.layer,
);

export interface AcpRegistryCatalogOptions {
  readonly cacheDir: string;
  readonly toolsDir: string;
  /** Owns the temp files of agents whose unpacker cannot clean up after a kill. */
  readonly runtimeTempDir?: string;
  readonly registryUrl?: string;
}

// Unpacks about 140 MB into TEMP on every launch and cannot remove it when the process is killed.
const UNPACKING_AGENT_IDS: ReadonlySet<string> = new Set(["antigravity-acp"]);

const INSTALL_LOCK_RETRY_COUNT = 300;
const INSTALL_LOCK_RETRY_DELAY = "100 millis";
const INSTALL_LOCK_STALE_MS = 5 * 60 * 1_000;
const PREPARED_BINARY_RESERVATION_MS = 30 * 1_000;

function registryLaunchIdentity(input: {
  readonly version: string | null;
  readonly distribution: ResolvedAcpRegistryDistribution;
  readonly commandOverride?: string;
}): string {
  const envEntries = Object.entries(input.distribution.env).toSorted(([left], [right]) =>
    compareText(left, right),
  );
  return JSON.stringify({
    version: input.version,
    kind: input.distribution.kind,
    ...(input.commandOverride ? { commandOverride: input.commandOverride } : {}),
    ...(input.distribution.packageName ? { packageName: input.distribution.packageName } : {}),
    ...(input.distribution.binaryTarget
      ? {
          archive: input.distribution.binaryTarget.archive,
          cmd: input.distribution.binaryTarget.cmd,
          sha256: input.distribution.binaryTarget.sha256 ?? null,
        }
      : {}),
    args: input.distribution.args,
    env: envEntries,
  });
}

function isAlreadyExists(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "AlreadyExists";
}

function normalizeRegistryCommandPath(command: string): ReadonlyArray<string> | undefined {
  const normalized = command.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (
    segments.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/u.test(normalized) ||
    segments.some((segment) => segment === "." || segment === "..")
  ) {
    return undefined;
  }
  return segments;
}

function validateArchiveEntries(output: string): boolean {
  return output
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .every((entry) => entry === "./" || normalizeRegistryCommandPath(entry) !== undefined);
}

type ArchiveKind = "raw" | "tar_bz2" | "tar_gz" | "zip";

function archiveKind(url: string): ArchiveKind {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".tar.gz") || pathname.endsWith(".tgz")) return "tar_gz";
  if (pathname.endsWith(".tar.bz2") || pathname.endsWith(".tbz2")) return "tar_bz2";
  if (pathname.endsWith(".zip")) return "zip";
  return "raw";
}

function archiveFileName(kind: ArchiveKind): string {
  switch (kind) {
    case "tar_gz":
      return "agent.tar.gz";
    case "tar_bz2":
      return "agent.tar.bz2";
    case "zip":
      return "agent.zip";
    case "raw":
      return "agent.bin";
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function searchRank(agent: AcpRegistryAgent, query: string): number | undefined {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return 100;

  const id = agent.id.toLowerCase();
  const name = agent.name.toLowerCase();
  const authors = (agent.authors ?? []).join(" ").toLowerCase();
  const description = agent.description.toLowerCase();
  const terms = normalized.split(/\s+/u);
  if (id === normalized || name === normalized) return 0;
  if (id.startsWith(normalized) || name.startsWith(normalized)) return 10;

  const identityTokens = `${id} ${name}`.split(/[^a-z0-9]+/u).filter(Boolean);
  if (terms.every((term) => identityTokens.some((token) => token.startsWith(term)))) return 20;
  if (terms.every((term) => id.includes(term) || name.includes(term))) return 30;
  if (terms.every((term) => authors.includes(term))) return 40;
  if (terms.every((term) => `${id} ${name} ${authors} ${description}`.includes(term))) return 50;
  return undefined;
}

export const makeAcpRegistryCatalog = Effect.fn("AcpRegistryCatalog.make")(function* (
  input: AcpRegistryCatalogOptions,
): Effect.fn.Return<
  AcpRegistryCatalog["Service"],
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | Digest.Digest
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderHost.ProviderHost
> {
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const sha256Hex = (data: Uint8Array) =>
    digester.digest(Digest.sha256, data).pipe(Effect.map(Hex.encode), Effect.orDie);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { settings: hostSettings } = yield* ProviderHost.ProviderHost;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const hostEnvironment = yield* HostProcess.Environment;
  const executableResolver = yield* SpawnExecutableResolution;
  const resolveExecutable = Effect.fn("AcpRegistryCatalog.resolveExecutable")(function* (
    command: string,
    environment: NodeJS.ProcessEnv,
  ) {
    return yield* Effect.promise(async () => executableResolver(command, platform, environment));
  });
  const linuxLibc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const platformTarget = resolveAcpRegistryPlatformTarget(platform, architecture, linuxLibc);
  const registryUrl = input.registryUrl ?? ACP_REGISTRY_URL;
  const registryDirectory = path.join(input.cacheDir, "acp-registry");
  const registryCachePath = path.join(registryDirectory, "registry.json");
  const installsDirectory = input.toolsDir;
  const agentInstallRoot = (agent: AcpRegistryAgent) =>
    path.join(installsDirectory, agent.id, encodeURIComponent(agent.version));
  const packageInstallRoot = (agent: AcpRegistryAgent, distribution: "npx" | "uvx") =>
    path.join(agentInstallRoot(agent), distribution === "npx" ? "npm" : "python");
  const packageBinDirectory = (agent: AcpRegistryAgent, distribution: "npx" | "uvx") =>
    distribution === "npx" && platform === "win32"
      ? packageInstallRoot(agent, distribution)
      : path.join(packageInstallRoot(agent, distribution), "bin");
  const isSamePath = Effect.fn("AcpRegistryCatalog.isSamePath")(function* (
    left: string,
    right: string,
  ) {
    const normalize = (value: string) =>
      platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (normalize(left) === normalize(right)) return true;
    const leftReal = yield* fileSystem.realPath(left).pipe(Effect.option);
    const rightReal = yield* fileSystem.realPath(right).pipe(Effect.option);
    return (
      Option.isSome(leftReal) &&
      Option.isSome(rightReal) &&
      normalize(leftReal.value) === normalize(rightReal.value)
    );
  });
  const packageReceiptsDirectory = path.join(registryDirectory, "package-installs");
  interface RegistryCacheState {
    readonly index: AcpRegistryIndex | undefined;
    // Unset while holding a cold disk cache, after a fallback, or after invalidateIndex.
    readonly fetchedAtMs: number | undefined;
    readonly failedAtMs: number | undefined;
    readonly lastFailure: AcpRegistryError | undefined;
    readonly fetchRevision: number;
    readonly attemptRevision: number;
    readonly invalidationGeneration: number;
  }
  const registryState = yield* Ref.make<RegistryCacheState>({
    index: undefined,
    fetchedAtMs: undefined,
    failedAtMs: undefined,
    lastFailure: undefined,
    fetchRevision: 0,
    attemptRevision: 0,
    invalidationGeneration: 0,
  });
  const registrySemaphore = yield* Semaphore.make(1);
  // Long installs must only block operations on the same agent.
  const installPermits = new Map<string, Semaphore.Semaphore>();
  const withInstallPermit = (agentId: string) => {
    const permit = installPermits.get(agentId) ?? Semaphore.makeUnsafe(1);
    installPermits.set(agentId, permit);
    return permit.withPermits(1);
  };
  const preparedBinaryReservations = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const runtimeTempDir = input.runtimeTempDir;
  if (runtimeTempDir !== undefined) {
    // Move leftovers of a previous server aside so the slow delete cannot race new runs.
    const parent = path.dirname(runtimeTempDir);
    const prefix = `${path.basename(runtimeTempDir)}.old-`;
    const retire = Effect.gen(function* () {
      if (yield* fileSystem.exists(runtimeTempDir)) {
        yield* fileSystem.makeTempDirectory({ directory: parent, prefix }).pipe(
          Effect.flatMap((retired) =>
            fileSystem.rename(runtimeTempDir, path.join(retired, "runtime")),
          ),
          Effect.catch(() => fileSystem.remove(runtimeTempDir, { recursive: true, force: true })),
        );
      }
      return yield* fileSystem.readDirectory(parent);
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const retired = (yield* retire).filter((entry) => entry.startsWith(prefix));
    yield* Effect.forkDetach(
      Effect.forEach(
        retired,
        (entry) =>
          fileSystem
            .remove(path.join(parent, entry), { recursive: true, force: true })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not remove leftover ACP agent temp files."),
              ),
            ),
        { discard: true },
      ),
    );
  }

  // One directory per process, removed after it exits; the next server start sweeps what Windows kept.
  const acquireRuntimeTempEnvironment = Effect.fn("AcpRegistryCatalog.acquireRuntimeTemp")(
    function* (root: string, environment: NodeJS.ProcessEnv) {
      const directory = yield* Effect.acquireRelease(
        fileSystem.makeDirectory(root, { recursive: true }).pipe(
          Effect.andThen(fileSystem.makeTempDirectory({ directory: root, prefix: "run-" })),
          Effect.mapError(
            (cause) =>
              new AcpRegistryError({
                reason: "install_failed",
                detail: "Could not create a temp directory for the ACP agent.",
                cause,
              }),
          ),
        ),
        (directory) => {
          const remove = fileSystem.remove(directory, { recursive: true, force: true });
          // Windows keeps a killed process's files locked for a few seconds after it exits.
          const retry = remove.pipe(
            Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
            Effect.catch(() => Effect.logWarning("Could not remove an ACP agent temp directory.")),
          );
          return remove.pipe(Effect.catch(() => Effect.asVoid(Effect.forkDetach(retry))));
        },
      );
      if (platform !== "win32") return { ...environment, TMPDIR: directory };
      // Windows env keys are case-insensitive; drop aliases so ours win.
      const rest = Object.fromEntries(
        Object.entries(environment).filter(([key]) => !["temp", "tmp"].includes(key.toLowerCase())),
      );
      return { ...rest, TEMP: directory, TMP: directory };
    },
  );

  const managerBinDirectory = Effect.fn("AcpRegistryCatalog.managerBinDirectory")(function* (
    runner: string,
  ) {
    const linkedTarget = yield* fileSystem.readLink(runner).pipe(Effect.option);
    if (Option.isNone(linkedTarget)) return path.dirname(runner);
    const target = path.isAbsolute(linkedTarget.value)
      ? linkedTarget.value
      : path.resolve(path.dirname(runner), linkedTarget.value);
    // Wrapper symlinks may identify the toolchain bin directory; npm-cli.js points inside npm instead.
    return path.basename(target) === path.basename(runner)
      ? path.dirname(target)
      : path.dirname(runner);
  });

  const reservePreparedBinary = Effect.fn("AcpRegistryCatalog.reservePreparedBinary")(function* (
    agentId: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(preparedBinaryReservations, (current) => {
      const next = new Map(Array.from(current).filter(([, expiresAt]) => expiresAt > now));
      next.set(agentId, now + PREPARED_BINARY_RESERVATION_MS);
      return next;
    });
  });

  const consumePreparedBinaryReservation = (agentId: string) =>
    Ref.update(preparedBinaryReservations, (current) => {
      if (!current.has(agentId)) return current;
      const next = new Map(current);
      next.delete(agentId);
      return next;
    });

  const hasPreparedBinaryReservation = Effect.fn("AcpRegistryCatalog.hasPreparedBinaryReservation")(
    function* (agentId: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(preparedBinaryReservations, (current) => {
        const expiresAt = current.get(agentId);
        if (expiresAt === undefined || expiresAt <= now) {
          if (expiresAt === undefined) return [false, current] as const;
          const next = new Map(current);
          next.delete(agentId);
          return [false, next] as const;
        }
        return [true, current] as const;
      });
    },
  );

  const assertHttpsUrl = Effect.fn("AcpRegistryCatalog.assertHttpsUrl")(function* (
    value: string,
    detail: string,
  ) {
    const valid = yield* decodeHttpsUrl(value).pipe(Effect.option);
    if (Option.isNone(valid)) {
      return yield* new AcpRegistryError({ reason: "registry_unavailable", detail });
    }
    return value;
  });

  const decodeRegistryText = Effect.fn("AcpRegistryCatalog.decodeRegistryText")(function* (
    text: string,
  ) {
    const decoded = yield* decodeJson(text).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: "ACP Registry returned invalid JSON.",
            cause,
          }),
      ),
    );
    const envelope = yield* decodeRegistryIndexEnvelope(decoded).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: "ACP Registry returned an invalid index.",
            cause,
          }),
      ),
    );
    const agents = envelope.agents.flatMap((candidate) => {
      const decodedAgent = decodeRegistryAgent(candidate);
      return Option.isSome(decodedAgent) ? [decodedAgent.value] : [];
    });
    const discarded = envelope.agents.length - agents.length;
    if (discarded > 0) {
      yield* Effect.logWarning("ignored invalid ACP Registry entries", { discarded });
    }
    return { version: envelope.version, agents } satisfies AcpRegistryIndex;
  });

  const readCachedRegistry = fileSystem
    .readFileString(registryCachePath)
    .pipe(Effect.flatMap(decodeRegistryText), Effect.option);

  const writeRegistryCache = (text: string) =>
    random.uuidV4().pipe(
      Effect.flatMap((id) => {
        const temporaryPath = `${registryCachePath}.${process.pid}-${id}.tmp`;
        return fileSystem
          .makeDirectory(registryDirectory, { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFileString(temporaryPath, text)),
            Effect.andThen(fileSystem.rename(temporaryPath, registryCachePath)),
            Effect.ensuring(fileSystem.remove(temporaryPath, { force: true }).pipe(Effect.ignore)),
          );
      }),
      Effect.ignore,
    );

  const fetchRegistry = Effect.fn("AcpRegistryCatalog.fetchRegistry")(function* () {
    yield* assertHttpsUrl(registryUrl, "ACP Registry index URL must use HTTPS.");
    const response = yield* httpClient.execute(HttpClientRequest.get(registryUrl)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: `Could not fetch ACP Registry index from ${registryUrl}.`,
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: REGISTRY_REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryError({
              reason: "registry_unavailable",
              detail: "Timed out fetching ACP Registry index.",
            }),
          ),
      }),
    );
    const collected = yield* collectUint8StreamText({
      stream: response.stream,
      maxBytes: MAX_REGISTRY_BYTES + 1,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: "Could not read ACP Registry response body.",
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: REGISTRY_REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryError({
              reason: "registry_unavailable",
              detail: "Timed out reading ACP Registry response body.",
            }),
          ),
      }),
    );
    if (collected.truncated || collected.bytes > MAX_REGISTRY_BYTES) {
      return yield* new AcpRegistryError({
        reason: "registry_unavailable",
        detail: `ACP Registry index exceeds ${MAX_REGISTRY_BYTES} bytes.`,
      });
    }
    if (collected.invalidUtf8) {
      return yield* new AcpRegistryError({
        reason: "registry_unavailable",
        detail: "ACP Registry index is not valid UTF-8.",
      });
    }
    const registry = yield* decodeRegistryText(collected.text);
    yield* writeRegistryCache(collected.text);
    return registry;
  });

  const refreshRegistry = Effect.fn("AcpRegistryCatalog.refreshRegistry")(function* (options?: {
    readonly maxAgeMs?: number;
    readonly failureBackoffMs?: number;
    readonly observedFetchRevision?: number;
    readonly observedAttemptRevision?: number;
  }) {
    const initial = yield* Ref.get(registryState);
    const startFetchRevision = options?.observedFetchRevision ?? initial.fetchRevision;
    const startAttemptRevision = options?.observedAttemptRevision ?? initial.attemptRevision;
    const maxAgeMs = options?.maxAgeMs;
    const failureBackoffMs = options?.failureBackoffMs;
    return yield* registrySemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(registryState);
        const now = yield* Clock.currentTimeMillis;
        if (
          maxAgeMs !== undefined &&
          current.index !== undefined &&
          current.fetchedAtMs !== undefined &&
          now >= current.fetchedAtMs &&
          now - current.fetchedAtMs < maxAgeMs
        ) {
          return { index: current.index, changed: false };
        }
        if (
          current.index !== undefined &&
          (current.fetchRevision !== startFetchRevision ||
            (failureBackoffMs !== undefined && current.attemptRevision !== startAttemptRevision))
        ) {
          return { index: current.index, changed: false };
        }
        if (
          failureBackoffMs !== undefined &&
          current.index === undefined &&
          current.attemptRevision !== startAttemptRevision &&
          current.lastFailure !== undefined
        ) {
          return yield* current.lastFailure;
        }
        if (
          failureBackoffMs !== undefined &&
          current.failedAtMs !== undefined &&
          now >= current.failedAtMs &&
          now - current.failedAtMs < failureBackoffMs
        ) {
          if (current.index !== undefined) return { index: current.index, changed: false };
          if (current.lastFailure !== undefined) return yield* current.lastFailure;
        }

        const startInvalidationGeneration = current.invalidationGeneration;
        const previousIndex = current.index;
        const outcome = yield* fetchRegistry().pipe(
          Effect.map((index) => ({ _tag: "fetched" as const, index })),
          Effect.catch((networkError) =>
            Effect.gen(function* () {
              // Prefer an already-loaded index over disk so a cache-write failure cannot regress it.
              const inMemory = (yield* Ref.get(registryState)).index;
              if (inMemory !== undefined) {
                return { _tag: "fallback" as const, index: inMemory, error: networkError };
              }
              const cached = yield* readCachedRegistry;
              if (Option.isSome(cached)) {
                return { _tag: "fallback" as const, index: cached.value, error: networkError };
              }
              return { _tag: "failed" as const, error: networkError };
            }),
          ),
        );
        const completedAt = yield* Clock.currentTimeMillis;
        if (outcome._tag === "fetched") {
          const changed =
            previousIndex !== undefined &&
            encodeUnknownJson(previousIndex) !== encodeUnknownJson(outcome.index);
          yield* Ref.update(registryState, (state) => {
            const invalidatedMidFlight =
              state.invalidationGeneration !== startInvalidationGeneration;
            return {
              ...state,
              index: outcome.index,
              fetchedAtMs: invalidatedMidFlight ? state.fetchedAtMs : completedAt,
              failedAtMs: invalidatedMidFlight ? state.failedAtMs : undefined,
              lastFailure: invalidatedMidFlight ? state.lastFailure : undefined,
              fetchRevision: invalidatedMidFlight ? state.fetchRevision : state.fetchRevision + 1,
              attemptRevision: invalidatedMidFlight
                ? state.attemptRevision
                : state.attemptRevision + 1,
            };
          });
          return { index: outcome.index, changed };
        }
        yield* Ref.update(registryState, (state) => {
          const invalidatedMidFlight = state.invalidationGeneration !== startInvalidationGeneration;
          return {
            ...state,
            index: state.index ?? (outcome._tag === "fallback" ? outcome.index : undefined),
            fetchedAtMs: invalidatedMidFlight ? state.fetchedAtMs : undefined,
            failedAtMs: invalidatedMidFlight ? state.failedAtMs : completedAt,
            lastFailure: invalidatedMidFlight ? state.lastFailure : outcome.error,
            attemptRevision: invalidatedMidFlight
              ? state.attemptRevision
              : state.attemptRevision + 1,
          };
        });
        if (outcome._tag === "fallback") {
          return { index: outcome.index, changed: false };
        }
        return yield* outcome.error;
      }),
    );
  });

  const recentRegistry = Effect.fn("AcpRegistryCatalog.recentRegistry")(function* (
    maxAgeMs = REGISTRY_SEARCH_MAX_AGE_MS,
    failureBackoffMs?: number,
  ) {
    const current = yield* Ref.get(registryState);
    const now = yield* Clock.currentTimeMillis;
    // A clock moved back makes the stamp untrustworthy, so it counts as stale.
    if (
      current.index !== undefined &&
      current.fetchedAtMs !== undefined &&
      now >= current.fetchedAtMs &&
      now - current.fetchedAtMs < maxAgeMs
    ) {
      return { index: current.index, changed: false };
    }
    if (
      failureBackoffMs !== undefined &&
      current.index !== undefined &&
      current.failedAtMs !== undefined &&
      now >= current.failedAtMs &&
      now - current.failedAtMs < failureBackoffMs
    ) {
      return { index: current.index, changed: false };
    }
    return yield* refreshRegistry({
      maxAgeMs,
      ...(failureBackoffMs === undefined ? {} : { failureBackoffMs }),
      observedFetchRevision: current.fetchRevision,
      observedAttemptRevision: current.attemptRevision,
    });
  });

  const refreshIndex: AcpRegistryCatalog["Service"]["refreshIndex"] = Effect.fn(
    "AcpRegistryCatalog.refreshIndex",
  )(function* (options) {
    const result =
      options?.maxAgeMs === undefined
        ? yield* refreshRegistry(
            options?.failureBackoffMs === undefined
              ? undefined
              : { failureBackoffMs: options.failureBackoffMs },
          )
        : yield* recentRegistry(options.maxAgeMs, options.failureBackoffMs);
    return result.changed;
  });

  const invalidateIndex: AcpRegistryCatalog["Service"]["invalidateIndex"] = Effect.fn(
    "AcpRegistryCatalog.invalidateIndex",
  )(function* () {
    yield* Ref.update(registryState, (current) => ({
      ...current,
      fetchedAtMs: undefined,
      failedAtMs: undefined,
      lastFailure: undefined,
      invalidationGeneration: current.invalidationGeneration + 1,
    }));
  });

  const loadRegistry = Effect.fn("AcpRegistryCatalog.loadRegistry")(function* () {
    const current = (yield* Ref.get(registryState)).index;
    if (current !== undefined) return current;

    const cached = yield* readCachedRegistry;
    if (Option.isNone(cached)) return (yield* refreshRegistry()).index;
    // Publish without waiting on an in-flight refresh, while letting a completed refresh win.
    return yield* Ref.modify(registryState, (state) =>
      state.index !== undefined
        ? ([state.index, state] as const)
        : ([cached.value, { ...state, index: cached.value }] as const),
    );
  });

  const runCommand = Effect.fn("AcpRegistryCatalog.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    options: {
      readonly cwd?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly timeout?: Duration.Input;
      readonly truncatedOutputReason?: AcpRegistryErrorReason;
      readonly maxStdoutBytes?: number;
    } = {},
  ) {
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveSpawnCommand(
        command,
        args,
        options.env === undefined ? {} : { env: options.env },
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env === undefined ? {} : { env: options.env }),
          shell: resolved.shell,
        }),
      );
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({
            stream: child.stdout,
            maxBytes: options.maxStdoutBytes ?? MAX_COMMAND_OUTPUT_BYTES,
          }),
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (tail, text) => `${tail}${text}`.slice(-MAX_COMMAND_ERROR_TAIL_CHARS),
            ),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `ACP Registry install command '${command}' exited with code ${Number(exitCode)}: ${stderr.trim()}`,
        });
      }
      // Truncated listings would bypass archive traversal validation.
      if (stdout.truncated) {
        return yield* new AcpRegistryError({
          reason: options.truncatedOutputReason ?? "archive_invalid",
          detail: `ACP Registry install command '${command}' produced more output than expected.`,
        });
      }
      return stdout.text;
    });
    const scoped = collect.pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isAcpRegistryError(cause)
          ? cause
          : new AcpRegistryError({
              reason: "install_failed",
              detail: `Could not run ACP Registry install command '${command}'.`,
              cause,
            }),
      ),
    );
    return yield* options.timeout === undefined
      ? scoped
      : scoped.pipe(
          Effect.timeoutOrElse({
            duration: options.timeout,
            orElse: () =>
              Effect.fail(
                new AcpRegistryError({
                  reason: "install_failed",
                  detail: `Timed out running ACP Registry install command '${command}'.`,
                }),
              ),
          }),
        );
  });

  const packageReceiptPath = (agentId: string, distribution: "npx" | "uvx", managerPath: string) =>
    sha256Hex(new TextEncoder().encode(`${distribution}\0${managerPath}`)).pipe(
      Effect.map((digest) =>
        path.join(packageReceiptsDirectory, `${agentId}-${digest.slice(0, 16)}.json`),
      ),
    );

  const readPackageReceipt = Effect.fn("AcpRegistryCatalog.readPackageReceipt")(function* (
    agent: AcpRegistryAgent,
    distribution: "npx" | "uvx",
    packageSpec: string,
    managerPath: string,
  ) {
    const receipt = yield* fileSystem
      .readFileString(yield* packageReceiptPath(agent.id, distribution, managerPath))
      .pipe(
        Effect.map(decodePackageInstallReceipt),
        Effect.orElseSucceed(() => Option.none()),
      );
    if (
      Option.isNone(receipt) ||
      receipt.value.agentId !== agent.id ||
      receipt.value.agentVersion !== agent.version ||
      receipt.value.distribution !== distribution ||
      receipt.value.packageSpec !== packageSpec ||
      receipt.value.managerPath !== managerPath ||
      receipt.value.binDirectory !== packageBinDirectory(agent, distribution) ||
      path.dirname(receipt.value.executablePath) !== receipt.value.binDirectory
    ) {
      return Option.none<AcpRegistryPackageInstallReceipt>();
    }
    const executableExists = yield* fileSystem
      .exists(receipt.value.executablePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!executableExists) return Option.none<AcpRegistryPackageInstallReceipt>();

    if (distribution === "npx") {
      const packageIdentity = parseNpxPackageSpec(packageSpec);
      if (receipt.value.packageRoot === undefined || receipt.value.packageVersion === undefined) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
      const manifest = yield* fileSystem
        .readFileString(path.join(receipt.value.packageRoot, "package.json"))
        .pipe(Effect.flatMap(decodeNpmPackageManifest), Effect.option);
      if (
        Option.isNone(manifest) ||
        manifest.value.name !== packageIdentity.name ||
        manifest.value.version !== packageIdentity.version ||
        receipt.value.packageVersion !== packageIdentity.version
      ) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
    }
    return receipt;
  });

  const writePackageReceipt = Effect.fn("AcpRegistryCatalog.writePackageReceipt")(
    function* (receipt: AcpRegistryPackageInstallReceipt) {
      const receiptPath = yield* packageReceiptPath(
        receipt.agentId,
        receipt.distribution,
        receipt.managerPath,
      );
      const temporaryPath = `${receiptPath}.${process.pid}.tmp`;
      yield* fileSystem.makeDirectory(packageReceiptsDirectory, { recursive: true });
      yield* fileSystem.remove(temporaryPath, { force: true });
      yield* fileSystem.writeFileString(temporaryPath, `${encodePackageInstallReceipt(receipt)}\n`);
      yield* fileSystem.remove(receiptPath, { force: true });
      yield* fileSystem.rename(temporaryPath, receiptPath);
    },
    Effect.mapError((cause) =>
      isAcpRegistryError(cause)
        ? cause
        : new AcpRegistryError({
            reason: "install_failed",
            detail: "Could not record the globally installed ACP Registry command.",
            cause,
          }),
    ),
  );

  const parsePackageManagerPath = Effect.fn("AcpRegistryCatalog.parsePackageManagerPath")(
    function* (managerPath: string, output: string) {
      const lines = output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length !== 1 || !path.isAbsolute(lines[0]!)) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `ACP Registry package manager '${managerPath}' returned an invalid global path.`,
        });
      }
      return lines[0]!;
    },
  );

  const npmCommandName = (
    agent: AcpRegistryAgent,
    packageName: string,
    manifest: typeof NpmPackageManifest.Type,
  ): string | undefined => {
    const packageBaseName = packageName.split("/").pop() ?? packageName;
    if (typeof manifest.bin === "string") return packageBaseName;
    const entries = Object.entries(manifest.bin).toSorted(([left], [right]) =>
      compareText(left, right),
    );
    if (entries.length === 1) return entries[0]![0];
    if (manifest.bin[packageBaseName] !== undefined) return packageBaseName;
    if (manifest.bin[agent.id] !== undefined) return agent.id;
    return new Set(entries.map(([, commandPath]) => commandPath)).size === 1
      ? entries[0]?.[0]
      : undefined;
  };

  const discoverNpmGlobalPackage = Effect.fn("AcpRegistryCatalog.discoverNpmGlobalPackage")(
    function* (
      agent: AcpRegistryAgent,
      packageSpec: string,
      managerPath: string,
      managedPrefix: string,
      environment: NodeJS.ProcessEnv,
    ) {
      const packageIdentity = parseNpxPackageSpec(packageSpec);
      const commandOptions = {
        env: environment,
        timeout: PACKAGE_QUERY_TIMEOUT,
        truncatedOutputReason: "install_failed" as const,
      } as const;
      const prefixArgs = ["--prefix", managedPrefix];
      const globalRoot = yield* runCommand(
        managerPath,
        ["root", "--global", ...prefixArgs],
        commandOptions,
      ).pipe(Effect.flatMap((output) => parsePackageManagerPath(managerPath, output)));
      const globalPrefix = yield* runCommand(
        managerPath,
        ["prefix", "--global", ...prefixArgs],
        commandOptions,
      ).pipe(Effect.flatMap((output) => parsePackageManagerPath(managerPath, output)));
      if (!(yield* isSamePath(globalPrefix, managedPrefix))) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `'${managerPath}' reported global prefix ${globalPrefix} instead of T3's managed prefix ${managedPrefix}. It may be a shim that ignores --prefix; put a real npm first on PATH.`,
        });
      }
      const packageRoot = path.join(globalRoot, ...packageIdentity.name.split("/"));
      const manifestPath = path.join(packageRoot, "package.json");
      const manifestInfo = yield* fileSystem.stat(manifestPath).pipe(Effect.option);
      if (Option.isNone(manifestInfo) || manifestInfo.value.size > MAX_PACKAGE_MANIFEST_BYTES) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
      const manifest = yield* fileSystem
        .readFileString(manifestPath)
        .pipe(Effect.flatMap(decodeNpmPackageManifest), Effect.option);
      if (
        Option.isNone(manifest) ||
        manifest.value.name !== packageIdentity.name ||
        manifest.value.version !== packageIdentity.version
      ) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
      const commandName = npmCommandName(agent, packageIdentity.name, manifest.value);
      if (commandName === undefined) return Option.none<AcpRegistryPackageInstallReceipt>();
      const binDirectory = platform === "win32" ? globalPrefix : path.join(globalPrefix, "bin");
      const executablePath = yield* resolveExecutable(
        path.join(binDirectory, commandName),
        environment,
      );
      return executablePath === undefined
        ? Option.none<AcpRegistryPackageInstallReceipt>()
        : Option.some<AcpRegistryPackageInstallReceipt>({
            agentId: agent.id,
            agentVersion: agent.version,
            distribution: "npx" as const,
            packageSpec,
            managerPath,
            binDirectory,
            executablePath,
            packageRoot,
            packageVersion: manifest.value.version,
          });
    },
  );

  const discoverUvGlobalPackage = Effect.fn("AcpRegistryCatalog.discoverUvGlobalPackage")(
    function* (
      agent: AcpRegistryAgent,
      packageSpec: string,
      managerPath: string,
      environment: NodeJS.ProcessEnv,
    ) {
      const packageIdentity = parseUvxPackageSpec(packageSpec);
      const installedTools = yield* runCommand(managerPath, ["tool", "list"], {
        env: environment,
        timeout: PACKAGE_QUERY_TIMEOUT,
        truncatedOutputReason: "install_failed",
      });
      const normalizedPackageName = packageIdentity.name.toLowerCase().replace(/[._-]+/gu, "-");
      const exactVersionInstalled = installedTools.split(/\r?\n/u).some((line) => {
        const match = /^(\S+) v(\S+)(?:\s|$)/u.exec(line);
        return (
          match?.[1]?.toLowerCase().replace(/[._-]+/gu, "-") === normalizedPackageName &&
          match[2] === packageIdentity.version
        );
      });
      if (!exactVersionInstalled) return Option.none<AcpRegistryPackageInstallReceipt>();
      const binDirectory = yield* runCommand(managerPath, ["tool", "dir", "--bin"], {
        env: environment,
        timeout: PACKAGE_QUERY_TIMEOUT,
        truncatedOutputReason: "install_failed",
      }).pipe(Effect.flatMap((output) => parsePackageManagerPath(managerPath, output)));
      const managedBinEnvironment = { ...environment, PATH: binDirectory };
      let executablePath: string | undefined;
      for (const candidate of packageCommandCandidates(agent, packageIdentity.name)) {
        executablePath = yield* resolveExecutable(candidate, managedBinEnvironment);
        if (executablePath !== undefined) break;
      }
      return executablePath === undefined
        ? Option.none<AcpRegistryPackageInstallReceipt>()
        : Option.some<AcpRegistryPackageInstallReceipt>({
            agentId: agent.id,
            agentVersion: agent.version,
            distribution: "uvx" as const,
            packageSpec,
            managerPath,
            binDirectory,
            executablePath,
            packageVersion: packageIdentity.version,
          });
    },
  );

  const npmOwnerPid = (entry: string) =>
    /^([1-9]\d{0,9})-(?:unknown-)?[a-f0-9-]+$/u.exec(entry)?.[1];
  const npmOwnerIdentity = (entry: string) => {
    const match = /^[1-9]\d{0,9}-([a-f0-9]{48}|[a-f0-9]{64})-/u.exec(entry)?.[1];
    return match === undefined
      ? undefined
      : { kind: match.length === 64 ? ("proc" as const) : ("ps" as const), value: match };
  };
  const npmOwnerIsAlive = (pid: string) => {
    const number = Number(pid);
    if (number > 0x7fffffff) return true;
    try {
      process.kill(number, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const parseLinuxProcStart = (stat: string) => {
    const commEnd = stat.lastIndexOf(")");
    if (commEnd < 0) return undefined;
    const startTime = stat
      .slice(commEnd + 1)
      .trim()
      .split(/\s+/u)[19];
    return startTime !== undefined && /^\d+$/u.test(startTime) ? startTime : undefined;
  };

  let selfProcessStart: string | undefined;
  const npmLockProcessStart = Effect.fn("AcpRegistryCatalog.npmLockProcessStart")(function* (
    pid: string,
    source?: "proc" | "ps",
  ) {
    if (source === "proc" || (source === undefined && platform === "linux")) {
      const stat = yield* fileSystem.readFileString(`/proc/${pid}/stat`).pipe(Effect.option);
      const startTime = Option.isSome(stat) ? parseLinuxProcStart(stat.value) : undefined;
      const bootId = yield* fileSystem.readFileString("/proc/sys/kernel/random/boot_id").pipe(
        Effect.map((value) => value.trim()),
        Effect.option,
      );
      if (startTime !== undefined && Option.isSome(bootId) && bootId.value.length > 0) {
        return yield* sha256Hex(new TextEncoder().encode(`linux:${bootId.value}:${startTime}`));
      }
      if (source === "proc") return undefined;
    }
    // Only query the lock owner's start time, in a stable locale and time zone.
    const output = yield* runCommand("/bin/ps", ["-p", pid, "-o", "lstart="], {
      env: { ...hostEnvironment, LC_ALL: "C", TZ: "UTC" },
      timeout: "5 seconds",
      maxStdoutBytes: 256,
      truncatedOutputReason: "install_failed",
    }).pipe(Effect.orElseSucceed(() => ""));
    const started = output.trim().replace(/\s+/gu, " ");
    if (!/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u.test(started)) {
      return undefined;
    }
    // Normalize single-digit days so the encoded identity has a fixed length.
    return Hex.encode(new TextEncoder().encode(started.replace(/ (\d) /u, " 0$1 ")));
  });

  const ensureSelfProcessStart = Effect.fn("AcpRegistryCatalog.ensureSelfProcessStart")(function* (
    contextLabel: string,
  ) {
    if (selfProcessStart === undefined) {
      for (let attempt = 0; attempt < 2 && selfProcessStart === undefined; attempt += 1) {
        selfProcessStart = yield* npmLockProcessStart(String(process.pid));
      }
    }
    if (selfProcessStart === undefined) {
      return yield* new AcpRegistryError({
        reason: "install_failed",
        detail: `Could not identify the process start time for ${contextLabel}.`,
      });
    }
    return selfProcessStart;
  });

  const isLiveNpmOwnerEntry = Effect.fn("AcpRegistryCatalog.isLiveNpmOwnerEntry")(function* (
    entry: string,
  ) {
    const pid = npmOwnerPid(entry);
    if (pid === undefined || !npmOwnerIsAlive(pid)) return false;
    const recorded = npmOwnerIdentity(entry);
    if (recorded === undefined) return true;
    const current = yield* npmLockProcessStart(pid, recorded.kind);
    return current === undefined || current === recorded.value;
  });

  // pgrep handles legacy launches without returning unrelated processes' arguments.
  const legacyNpmInstallInUse = Effect.fn("AcpRegistryCatalog.legacyNpmInstallInUse")(
    function* (prefixes: ReadonlyArray<string>) {
      const pattern = prefixes
        .map((prefix) => (prefix + path.sep).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
        .join("|");
      const child = yield* spawner.spawn(
        ChildProcess.make("/usr/bin/pgrep", ["-f", pattern], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
      // Exit 1 means no match. Any other status is unsafe to prune.
      return Number(yield* child.exitCode) !== 1;
    },
    Effect.scoped,
    (effect) =>
      effect.pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.map(Option.getOrElse(() => true)),
        Effect.orElseSucceed(() => true),
      ),
  );

  const supportsNpmRetention = supportsStableNpmTerminalPath(platform);
  const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
  const compareVersions = (left: string, right: string) =>
    left.localeCompare(right, "en", { numeric: true });

  const pruneOldNpmInstalls = Effect.fn("AcpRegistryCatalog.pruneOldNpmInstalls")(function* (
    agent: AcpRegistryAgent,
    packageSpec: string,
  ) {
    if (!supportsNpmRetention || !stableVersion.test(agent.version)) return;

    const parent = path.dirname(agentInstallRoot(agent));
    const realParent = yield* fileSystem.realPath(parent);
    if (realParent !== path.join(yield* fileSystem.realPath(installsDirectory), agent.id)) return;
    const versions = (yield* fileSystem.readDirectory(parent))
      .filter(
        (version) => stableVersion.test(version) && compareVersions(version, agent.version) < 0,
      )
      .sort((left, right) => compareVersions(right, left));
    const { name } = parseNpxPackageSpec(packageSpec);
    const installed: Array<{ root: string; prefix: string }> = [];
    for (const version of versions) {
      const root = path.join(realParent, version);
      const prefix = path.join(root, "npm");
      const realPrefix = yield* fileSystem.realPath(prefix).pipe(Effect.option);
      if (Option.getOrUndefined(realPrefix) !== prefix) continue;
      const manifestPath = path.join(
        prefix,
        "lib",
        "node_modules",
        ...name.split("/"),
        "package.json",
      );
      const info = yield* fileSystem.stat(manifestPath).pipe(Effect.option);
      if (
        Option.isNone(info) ||
        info.value.type !== "File" ||
        info.value.size > MAX_PACKAGE_MANIFEST_BYTES
      )
        continue;
      const manifest = yield* fileSystem
        .readFileString(manifestPath)
        .pipe(Effect.flatMap(decodeNpmPackageManifest), Effect.option);
      if (Option.isNone(manifest) || manifest.value.name !== name) continue;
      const executable = npmCommandName(agent, name, manifest.value);
      if (
        executable !== undefined &&
        (yield* assertExecutableInRoot(prefix, path.join(prefix, "bin", executable)).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ))
      ) {
        installed.push({ root, prefix });
      }
    }
    // Keep the closest installed rollback version, even when it is idle.
    const obsolete = installed.slice(1);
    if (obsolete.length === 0) return;

    const allEntries = yield* fileSystem.readDirectory(realParent);
    const installedPrefixes = new Set(installed.map((item) => item.prefix));
    const currentPrefix = packageInstallRoot(agent, "npx");
    const forwardingBins: Array<string> = [];
    for (const entry of allEntries) {
      if (entry.startsWith(".")) continue;
      const candidatePrefix = path.join(realParent, entry, "npm");
      if (installedPrefixes.has(candidatePrefix) || candidatePrefix === currentPrefix) continue;
      const candidateBin = path.join(candidatePrefix, "bin");
      if (
        (yield* fileSystem.exists(candidateBin).pipe(Effect.orElseSucceed(() => false))) &&
        !(yield* fileSystem
          .exists(path.join(candidatePrefix, "lib"))
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        forwardingBins.push(candidateBin, path.join(parent, entry, "npm", "bin"));
      }
    }

    const stableBin = npmTerminalBinDirectory(path, path.dirname(realParent), agent.id);
    for (const { root, prefix } of obsolete) {
      const entries = yield* fileSystem.readDirectory(root);
      let leased = false;
      for (const entry of entries) {
        if (!entry.startsWith(".npm-use-")) continue;
        if (yield* isLiveNpmOwnerEntry(entry.slice(".npm-use-".length))) {
          leased = true;
          break;
        }
      }
      if (
        leased ||
        // Terminal and forwarding-bin launches keep the link path in their command line, not a version.
        (yield* legacyNpmInstallInUse([
          prefix,
          path.join(parent, path.basename(root), "npm"),
          npmTerminalBinDirectory(path, installsDirectory, agent.id),
          stableBin,
          ...forwardingBins,
        ]))
      )
        continue;
      const bin = path.join(prefix, "bin");
      const commands = yield* fileSystem
        .readDirectory(bin)
        .pipe(Effect.orElseSucceed((): Array<string> => []));
      let allCommandsForwarded = true;
      for (const command of commands) {
        if (
          !(yield* fileSystem
            .exists(path.join(stableBin, command))
            .pipe(Effect.orElseSucceed(() => false)))
        ) {
          allCommandsForwarded = false;
          break;
        }
      }
      if (!allCommandsForwarded) continue;
      // Stage forwarding links before deleting the old prefix so a failure never breaks old shells.
      const stagedBin = path.join(root, `.npm-bin-${yield* random.uuidV4()}.tmp`);
      const staged = yield* Effect.gen(function* () {
        yield* fileSystem.makeDirectory(stagedBin, { recursive: true });
        for (const command of commands) {
          yield* fileSystem.symlink(
            path.relative(bin, path.join(stableBin, command)),
            path.join(stagedBin, command),
          );
        }
        return true;
      }).pipe(
        Effect.catch(() =>
          fileSystem
            .remove(stagedBin, { recursive: true, force: true })
            .pipe(Effect.ignore, Effect.as(false)),
        ),
      );
      if (!staged) continue;
      yield* fileSystem.remove(prefix, { recursive: true, force: true });
      yield* fileSystem.makeDirectory(prefix, { recursive: true });
      yield* fileSystem
        .rename(stagedBin, bin)
        .pipe(
          Effect.tapError(() =>
            fileSystem.remove(stagedBin, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
    }
  });

  const activateNpmTerminalBin = Effect.fn("AcpRegistryCatalog.activateNpmTerminalBin")(function* (
    agent: AcpRegistryAgent,
    receipt: AcpRegistryPackageInstallReceipt,
  ) {
    if (!supportsNpmRetention) return false;
    const stableBin = npmTerminalBinDirectory(path, installsDirectory, agent.id);
    const agentRoot = path.dirname(stableBin);
    const next = path.relative(agentRoot, receipt.binDirectory);
    const previous = yield* fileSystem.readLink(stableBin).pipe(Effect.option);
    if (Option.getOrUndefined(previous) === next) return true;
    if (Option.isSome(previous)) {
      const activeVersion = parseNpmTerminalBinVersion(previous.value, path.sep);
      if (
        activeVersion !== undefined &&
        parseSemver(activeVersion) !== null &&
        parseSemver(agent.version) !== null &&
        compareSemverVersions(activeVersion, agent.version) > 0 &&
        (yield* fileSystem
          .exists(path.join(stableBin, path.basename(receipt.executablePath)))
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        return false;
      }
    }
    const temporary = `${stableBin}.${yield* random.uuidV4()}.tmp`;
    yield* fileSystem
      .symlink(next, temporary)
      .pipe(
        Effect.andThen(fileSystem.rename(temporary, stableBin)),
        Effect.ensuring(fileSystem.remove(temporary, { force: true }).pipe(Effect.ignore)),
      );
    return true;
  });

  const reconcileNpmTerminal = (
    agent: AcpRegistryAgent,
    packageSpec: string,
    receipt: AcpRegistryPackageInstallReceipt,
  ) =>
    activateNpmTerminalBin(agent, receipt).pipe(
      Effect.andThen((activated) =>
        activated ? pruneOldNpmInstalls(agent, packageSpec) : Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not activate or prune ACP Registry npm installs.", cause),
      ),
    );

  const ensureGlobalPackage = Effect.fn("AcpRegistryCatalog.ensureGlobalPackage")(function* (
    agent: AcpRegistryAgent,
    distribution: "npx" | "uvx",
    packageSpec: string,
    environment: NodeJS.ProcessEnv,
  ) {
    const managerName = packageManagerFor(distribution)!;
    const managerPath = yield* resolveExecutable(managerName, environment);
    if (managerPath === undefined) {
      return yield* new AcpRegistryError({
        reason: "runner_unavailable",
        detail: `ACP Registry agent ${agent.id} requires '${managerName}', but it is not available on this environment's PATH.`,
      });
    }
    const receipt = yield* readPackageReceipt(agent, distribution, packageSpec, managerPath);
    if (Option.isSome(receipt) && distribution === "npx") {
      yield* reconcileNpmTerminal(agent, packageSpec, receipt.value);
      return receipt.value;
    }

    const packageRoot = packageInstallRoot(agent, distribution);
    yield* fileSystem.makeDirectory(packageRoot, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "install_failed",
            detail: `Could not create the managed install directory for ${agent.id}.`,
            cause,
          }),
      ),
    );
    const packageBin = path.join(packageRoot, "bin");
    const backupBin =
      distribution === "npx" &&
      supportsNpmRetention &&
      !(yield* fileSystem
        .exists(path.join(packageRoot, "lib"))
        .pipe(Effect.orElseSucceed(() => false))) &&
      (yield* fileSystem.exists(packageBin).pipe(Effect.orElseSucceed(() => false)))
        ? path.join(path.dirname(packageRoot), `.npm-bin-backup-${yield* random.uuidV4()}.tmp`)
        : undefined;
    if (backupBin !== undefined) {
      // Preserve forwarding links aside so a failed reinstall restores working old-shell commands.
      yield* fileSystem.rename(packageBin, backupBin).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryError({
              reason: "install_failed",
              detail: `Could not reset the managed install directory for ${agent.id}.`,
              cause,
            }),
        ),
      );
    }
    const restoreForwardingBin = <A, E>(exit: Exit.Exit<A, E>) =>
      backupBin === undefined
        ? Effect.void
        : Exit.isSuccess(exit)
          ? fileSystem.remove(backupBin, { recursive: true, force: true }).pipe(Effect.ignore)
          : fileSystem
              .remove(packageRoot, { recursive: true, force: true })
              .pipe(
                Effect.andThen(fileSystem.makeDirectory(packageRoot, { recursive: true })),
                Effect.andThen(fileSystem.rename(backupBin, packageBin)),
                Effect.ignore,
              );

    const packageEnvironment =
      distribution === "npx"
        ? { ...withoutNpmPrefix(environment, platform), npm_config_prefix: packageRoot }
        : {
            ...environment,
            UV_TOOL_DIR: packageRoot,
            UV_TOOL_BIN_DIR: packageBinDirectory(agent, distribution),
          };
    const installOutcome = yield* Effect.gen(function* () {
      if (Option.isSome(receipt)) {
        const installed = yield* discoverUvGlobalPackage(
          agent,
          packageSpec,
          managerPath,
          packageEnvironment,
        );
        if (Option.isSome(installed)) return installed.value;
      }

      const discover =
        distribution === "npx"
          ? () =>
              discoverNpmGlobalPackage(
                agent,
                packageSpec,
                managerPath,
                packageRoot,
                packageEnvironment,
              )
          : () => discoverUvGlobalPackage(agent, packageSpec, managerPath, packageEnvironment);
      const existing = yield* discover();
      if (Option.isSome(existing)) {
        yield* writePackageReceipt(existing.value);
        return existing.value;
      }

      const managerDirectory = yield* managerBinDirectory(managerPath);
      const installEnvironment = withPreferredPath(packageEnvironment, managerDirectory, platform);
      if (distribution === "npx") {
        yield* runCommand(
          managerPath,
          ["install", "--global", packageSpec, "--prefix", packageRoot],
          {
            env: installEnvironment,
            timeout: PACKAGE_INSTALL_TIMEOUT,
            truncatedOutputReason: "install_failed",
          },
        );
      } else {
        yield* runCommand(managerPath, ["tool", "install", "--force", packageSpec], {
          env: installEnvironment,
          timeout: PACKAGE_INSTALL_TIMEOUT,
          truncatedOutputReason: "install_failed",
        });
      }

      if (distribution === "npx") {
        const installed = yield* discoverNpmGlobalPackage(
          agent,
          packageSpec,
          managerPath,
          packageRoot,
          packageEnvironment,
        );
        if (Option.isNone(installed)) {
          return yield* new AcpRegistryError({
            reason: "install_failed",
            detail: `ACP Registry installed ${packageSpec}, but could not resolve its global command.`,
          });
        }
        yield* writePackageReceipt(installed.value);
        return installed.value;
      }

      const installed = yield* discoverUvGlobalPackage(
        agent,
        packageSpec,
        managerPath,
        packageEnvironment,
      );
      if (Option.isNone(installed)) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `ACP Registry installed ${packageSpec}, but could not resolve its global command.`,
        });
      }
      yield* writePackageReceipt(installed.value);
      return installed.value;
    }).pipe(Effect.onExit(restoreForwardingBin));

    if (distribution === "npx") {
      // Move existing terminals to the validated version before pruning any of their old targets.
      yield* reconcileNpmTerminal(agent, packageSpec, installOutcome);
    }
    return installOutcome;
  });

  const acquireInstallLock = Effect.fn("AcpRegistryCatalog.acquireInstallLock")(function* (
    lockPath: string,
  ) {
    for (let attempt = 0; attempt < INSTALL_LOCK_RETRY_COUNT; attempt += 1) {
      const acquired = yield* Effect.acquireRelease(
        fileSystem.writeFileString(lockPath, "", { flag: "wx" }),
        () => fileSystem.remove(lockPath, { force: true }).pipe(Effect.ignore),
      ).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => isAlreadyExists(error),
          () => Effect.succeed(false),
        ),
      );
      if (acquired) return;
      const now = yield* Clock.currentTimeMillis;
      const lockInfo = yield* fileSystem.stat(lockPath).pipe(Effect.option);
      const mtime = Option.flatMap(lockInfo, (info) => info.mtime);
      if (Option.isSome(mtime) && now - mtime.value.getTime() > INSTALL_LOCK_STALE_MS) {
        yield* fileSystem.remove(lockPath, { force: true });
        continue;
      }
      yield* Effect.sleep(INSTALL_LOCK_RETRY_DELAY);
    }
    return yield* new AcpRegistryError({
      reason: "install_failed",
      detail: `Timed out waiting for ACP Registry install lock ${lockPath}.`,
    });
  });

  const removeEmptyNpmLock = (lockPath: string) =>
    fileSystem.remove(lockPath, { force: true }).pipe(Effect.ignore);

  const releaseNpmInstallLock = (lockPath: string, owner: string) =>
    fileSystem.remove(path.join(lockPath, owner), { force: true }).pipe(
      Effect.ignore,
      // A replacement lock has a different owner entry, so rmdir cannot remove it.
      Effect.andThen(removeEmptyNpmLock(lockPath)),
    );

  const acquireNpmInstallLock = Effect.fn("AcpRegistryCatalog.acquireNpmInstallLock")(
    function* (lockPath: string) {
      const started = yield* ensureSelfProcessStart(`ACP Registry npm install lock ${lockPath}`);
      const owner = `${process.pid}-${started}-${yield* random.uuidV4()}`;
      const candidate = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ directory: path.dirname(lockPath), prefix: ".npm-lock-" }),
        (directory) =>
          fileSystem.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      );
      yield* fileSystem.writeFileString(path.join(candidate, owner), "");
      while (true) {
        const acquired = yield* Effect.acquireRelease(
          // Publishing a populated directory avoids an ownerless lock after a crash.
          fileSystem.rename(candidate, lockPath),
          () => releaseNpmInstallLock(lockPath, owner),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) =>
              isAlreadyExists(error) ||
              (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "ENOTEMPTY",
            () => Effect.succeed(false),
          ),
        );
        if (acquired) return;

        const entries = yield* fileSystem.readDirectory(lockPath).pipe(Effect.option);
        for (const entry of Option.getOrElse(entries, () => [])) {
          if (!(yield* isLiveNpmOwnerEntry(entry))) {
            yield* releaseNpmInstallLock(lockPath, entry);
          }
        }
        if (!(yield* fileSystem.exists(lockPath))) continue;
        yield* Effect.sleep(NPM_INSTALL_LOCK_RETRY_DELAY);
      }
    },
    (effect, lockPath) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: NPM_INSTALL_LOCK_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AcpRegistryError({
                reason: "install_failed",
                detail: `Timed out waiting for ACP Registry npm install lock ${lockPath}.`,
              }),
            ),
        }),
      ),
  );

  const useManagedPackage = Effect.fn("AcpRegistryCatalog.useManagedPackage")(function* (
    agent: AcpRegistryAgent,
    distribution: "npx" | "uvx",
    packageSpec: string,
    environment: NodeJS.ProcessEnv,
    sessionScope?: Scope.Scope,
  ) {
    const install = ensureGlobalPackage(agent, distribution, packageSpec, environment);
    if (distribution !== "npx" || !supportsNpmRetention) return yield* install;

    const root = agentInstallRoot(agent);
    const parent = path.dirname(root);
    return yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(parent, { recursive: true });
      yield* acquireNpmInstallLock(path.join(parent, ".npm-install-lock"));
      const installed = yield* install;
      if (sessionScope !== undefined) {
        const started = yield* ensureSelfProcessStart(`ACP Registry npm lease for ${agent.id}`);
        const nonce = yield* random.uuidV4();
        const lease = path.join(root, `.npm-use-${process.pid}-${started}-${nonce}`);
        // Publish the lease under the same lock used by pruning, before returning a launch path.
        yield* Effect.uninterruptible(
          fileSystem
            .writeFileString(lease, "", { flag: "wx" })
            .pipe(
              Effect.andThen(
                Scope.addFinalizer(
                  sessionScope,
                  fileSystem.remove(lease, { force: true }).pipe(Effect.ignore),
                ),
              ),
            ),
        );
      }
      return installed;
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isAcpRegistryError(cause)
          ? cause
          : new AcpRegistryError({
              reason: "install_failed",
              detail: `Could not reserve the managed npm install for ${agent.id}.`,
              cause,
            }),
      ),
    );
  });

  const assertExecutableInRoot = Effect.fn("AcpRegistryCatalog.assertExecutableInRoot")(function* (
    root: string,
    executablePath: string,
    options?: { readonly makeExecutable?: boolean },
  ) {
    const rootRealPath = yield* fileSystem.realPath(root);
    const executableRealPath = yield* fileSystem.realPath(executablePath);
    const relative = path.relative(rootRealPath, executableRealPath);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new AcpRegistryError({
        reason: "archive_invalid",
        detail: "ACP Registry archive command resolves outside its installation directory.",
      });
    }
    // chmod follows symlinks, so only change the mode once the real path is known to be inside.
    if (options?.makeExecutable && platform !== "win32") {
      yield* fileSystem.chmod(executableRealPath, 0o755);
    }
    const info = yield* fileSystem.stat(executableRealPath);
    const hasExecutableMode = platform === "win32" || (info.mode & 0o111) !== 0;
    if (info.type !== "File" || !hasExecutableMode) {
      return yield* new AcpRegistryError({
        reason: "archive_invalid",
        detail: "ACP Registry archive command is not a regular executable file.",
      });
    }
    return executableRealPath;
  });

  const binaryPaths = (agent: AcpRegistryAgent, target: typeof AcpRegistryBinaryTarget.Type) => {
    const commandSegments = normalizeRegistryCommandPath(target.cmd);
    const matchedPlatformTarget =
      resolveAcpRegistryPlatformTargetCandidates(platformTarget).find(
        (candidate) => agent.distribution.binary?.[candidate] === target,
      ) ?? platformTarget;
    if (matchedPlatformTarget === undefined || commandSegments === undefined) return undefined;
    const installRoot = path.join(agentInstallRoot(agent), matchedPlatformTarget);
    return {
      commandSegments,
      installRoot,
      platformTarget: matchedPlatformTarget,
      executablePath: path.join(installRoot, ...commandSegments),
    };
  };

  const hasInstalledBinaryVersion = Effect.fn("AcpRegistryCatalog.hasInstalledBinaryVersion")(
    function* (agentId: string) {
      const agentRoot = path.join(installsDirectory, agentId);
      const versions = yield* fileSystem
        .readDirectory(agentRoot)
        .pipe(Effect.orElseSucceed((): Array<string> => []));
      for (const version of versions) {
        if (version.startsWith(".")) continue;
        for (const candidateTarget of resolveAcpRegistryPlatformTargetCandidates(platformTarget)) {
          if (
            yield* fileSystem
              .exists(path.join(agentRoot, version, candidateTarget))
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            return true;
          }
        }
      }
      return false;
    },
  );

  const installBinary = Effect.fn("AcpRegistryCatalog.installBinary")(function* (
    agent: AcpRegistryAgent,
    target: typeof AcpRegistryBinaryTarget.Type,
  ) {
    if (platformTarget === undefined) {
      return yield* new AcpRegistryError({
        reason: "unsupported_platform",
        detail: `ACP Registry does not support platform ${platform}-${architecture}.`,
      });
    }
    const paths = binaryPaths(agent, target);
    if (paths === undefined) {
      return yield* new AcpRegistryError({
        reason: "archive_invalid",
        detail: `ACP Registry agent ${agent.id} declares an unsafe command path '${target.cmd}'.`,
      });
    }
    const { commandSegments, installRoot, executablePath } = paths;
    if (yield* fileSystem.exists(executablePath).pipe(Effect.orElseSucceed(() => false))) {
      return yield* assertExecutableInRoot(installRoot, executablePath).pipe(
        Effect.mapError((cause) =>
          isAcpRegistryError(cause)
            ? cause
            : new AcpRegistryError({
                reason: "install_failed",
                detail: `Could not validate cached ACP Registry agent ${agent.id}.`,
                cause,
              }),
        ),
      );
    }

    yield* fileSystem.makeDirectory(path.dirname(installRoot), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "install_failed",
            detail: `Could not create ACP Registry cache for ${agent.id}.`,
            cause,
          }),
      ),
    );
    const lockPath = `${installRoot}.lock`;

    return yield* Effect.gen(function* () {
      yield* acquireInstallLock(lockPath).pipe(
        Effect.mapError((cause) =>
          isAcpRegistryError(cause)
            ? cause
            : new AcpRegistryError({
                reason: "install_failed",
                detail: `Could not acquire install lock for ACP Registry agent ${agent.id}.`,
                cause,
              }),
        ),
      );
      if (yield* fileSystem.exists(executablePath).pipe(Effect.orElseSucceed(() => false))) {
        return yield* assertExecutableInRoot(installRoot, executablePath);
      }
      const temporaryRoot = yield* fileSystem.makeTempDirectoryScoped({
        directory: path.dirname(installRoot),
        prefix: `.${agent.id}-install-`,
      });
      const extractionRoot = path.join(temporaryRoot, "extracted");
      yield* fileSystem.makeDirectory(extractionRoot, { recursive: true });
      const kind = archiveKind(target.archive);
      const archivePath = path.join(temporaryRoot, archiveFileName(kind));
      const response = yield* httpClient.execute(HttpClientRequest.get(target.archive)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.mapError(
          (cause) =>
            new AcpRegistryError({
              reason: "download_failed",
              detail: `Could not download ACP Registry agent ${agent.id} ${agent.version}.`,
              cause,
            }),
        ),
        Effect.timeoutOrElse({
          duration: ARCHIVE_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AcpRegistryError({
                reason: "download_failed",
                detail: `Timed out downloading ACP Registry agent ${agent.id} ${agent.version}.`,
              }),
            ),
        }),
      );
      // Stream hashes to avoid buffering large archives; Effect Crypto requires a whole buffer.
      const hash = sha256.create();
      let downloadedBytes = 0;
      yield* response.stream.pipe(
        Stream.tap((chunk) => {
          if (downloadedBytes + chunk.byteLength > MAX_ARCHIVE_BYTES) {
            return Effect.fail(
              new AcpRegistryError({
                reason: "archive_invalid",
                detail: `ACP Registry agent ${agent.id} archive exceeds ${MAX_ARCHIVE_BYTES} bytes.`,
              }),
            );
          }
          downloadedBytes += chunk.byteLength;
          hash.update(chunk);
          return Effect.void;
        }),
        Stream.run(fileSystem.sink(archivePath)),
        Effect.mapError((cause) =>
          isAcpRegistryError(cause)
            ? cause
            : new AcpRegistryError({
                reason: "download_failed",
                detail: `Could not save ACP Registry agent ${agent.id} ${agent.version}.`,
                cause,
              }),
        ),
        Effect.timeoutOrElse({
          duration: ARCHIVE_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AcpRegistryError({
                reason: "download_failed",
                detail: `Timed out reading ACP Registry agent ${agent.id} download.`,
              }),
            ),
        }),
      );
      if (target.sha256 !== undefined) {
        const actual = Hex.encode(hash.digest());
        if (actual !== target.sha256.toLowerCase()) {
          return yield* new AcpRegistryError({
            reason: "checksum_mismatch",
            detail: `ACP Registry agent ${agent.id} download did not match its declared SHA-256.`,
          });
        }
      }

      if (kind === "raw") {
        const targetPath = path.join(extractionRoot, ...commandSegments);
        yield* fileSystem.makeDirectory(path.dirname(targetPath), { recursive: true });
        yield* fileSystem.rename(archivePath, targetPath);
      } else {
        const tarCommand =
          platformTarget === "windows-aarch64" &&
          paths.platformTarget === "windows-x86_64" &&
          kind === "zip"
            ? cliArchiveTarCommand(platform, hostEnvironment)
            : "tar";
        const listArgs =
          kind === "tar_gz"
            ? ["-tzf", archivePath]
            : kind === "tar_bz2"
              ? ["-tjf", archivePath]
              : platform === "win32"
                ? ["-tf", archivePath]
                : undefined;
        const listingOptions = { maxStdoutBytes: MAX_ARCHIVE_LISTING_BYTES };
        const entries =
          listArgs === undefined
            ? yield* runCommand("unzip", ["-Z1", archivePath], listingOptions)
            : yield* runCommand(tarCommand, listArgs, listingOptions);
        if (!validateArchiveEntries(entries)) {
          return yield* new AcpRegistryError({
            reason: "archive_invalid",
            detail: `ACP Registry agent ${agent.id} archive contains an unsafe path.`,
          });
        }
        if (kind === "zip" && platform !== "win32") {
          yield* runCommand("unzip", ["-q", archivePath, "-d", extractionRoot]);
        } else {
          const extractFlag = kind === "tar_gz" ? "-xzf" : kind === "tar_bz2" ? "-xjf" : "-xf";
          yield* runCommand(tarCommand, [extractFlag, archivePath, "-C", extractionRoot]);
        }
      }

      const stagedExecutable = path.join(extractionRoot, ...commandSegments);
      if (!(yield* fileSystem.exists(stagedExecutable).pipe(Effect.orElseSucceed(() => false)))) {
        return yield* new AcpRegistryError({
          reason: "archive_invalid",
          detail: `ACP Registry archive for ${agent.id} did not contain '${target.cmd}'.`,
        });
      }
      yield* assertExecutableInRoot(extractionRoot, stagedExecutable, { makeExecutable: true });
      yield* fileSystem.remove(installRoot, { recursive: true, force: true });
      yield* fileSystem.rename(extractionRoot, installRoot);
      return yield* assertExecutableInRoot(installRoot, executablePath);
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isAcpRegistryError(cause)
          ? cause
          : new AcpRegistryError({
              reason: "install_failed",
              detail: `Could not install ACP Registry agent ${agent.id}.`,
              cause,
            }),
      ),
    );
  });

  const findAgent = Effect.fn("AcpRegistryCatalog.findAgent")(function* (
    registry: AcpRegistryIndex,
    agentId: string,
  ) {
    const agent = registry.agents.find((candidate) => candidate.id === agentId.trim());
    if (agent === undefined) {
      return yield* new AcpRegistryError({
        reason: "agent_not_found",
        detail: `ACP Registry does not contain agent '${agentId.trim()}'.`,
      });
    }
    return agent;
  });

  const compatibleDistribution = Effect.fn("AcpRegistryCatalog.compatibleDistribution")(function* (
    agent: AcpRegistryAgent,
    preference: AcpRegistryDistributionPreference,
    commandOverride = "",
  ) {
    const distribution = resolveAcpRegistryDistribution({
      agent,
      preference,
      platformTarget,
      commandOverride: commandOverride.trim() !== "",
    });
    if (distribution === undefined) {
      return yield* new AcpRegistryError({
        reason: platformTarget === undefined ? "unsupported_platform" : "unsupported_distribution",
        detail: `ACP Registry agent ${agent.id} has no ${preference === "auto" ? "compatible" : preference} distribution for ${platform}-${architecture}.`,
      });
    }
    return distribution;
  });

  const search: AcpRegistryCatalog["Service"]["search"] = Effect.fn("AcpRegistryCatalog.search")(
    function* (input) {
      const { index: registry } = yield* recentRegistry();
      const ranked = [];
      const managerAvailability = new Map<string, boolean>();
      for (const agent of registry.agents) {
        const distribution = resolveAcpRegistryDistribution({
          agent,
          preference: "auto",
          platformTarget,
        });
        const rank = searchRank(agent, input.query);
        if (distribution === undefined || rank === undefined) continue;
        const packageManager = packageManagerFor(distribution.kind);
        if (packageManager !== undefined) {
          let available = managerAvailability.get(packageManager);
          if (available === undefined) {
            available = (yield* resolveExecutable(packageManager, hostEnvironment)) !== undefined;
            managerAvailability.set(packageManager, available);
          }
          if (!available) continue;
        }
        ranked.push({ agent, distribution, rank });
      }
      ranked.sort(
        (left, right) =>
          left.rank - right.rank ||
          compareText(left.agent.name.toLowerCase(), right.agent.name.toLowerCase()) ||
          compareText(left.agent.id, right.agent.id),
      );
      const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
      return {
        agents: ranked.slice(0, limit).map(({ agent, distribution }) => ({
          id: agent.id,
          name: agent.name,
          version: agent.version,
          description: agent.description,
          authors: agent.authors ?? [],
          license: agent.license ?? null,
          website: agent.website ?? null,
          repository: agent.repository ?? null,
          icon: agent.icon ?? null,
          distribution: distribution.kind,
          integrity:
            distribution.kind === "binary" && distribution.binaryTarget?.sha256 !== undefined
              ? "sha256"
              : "registry",
        })),
      } satisfies AcpRegistrySearchResult;
    },
  );

  const prepare: AcpRegistryCatalog["Service"]["prepare"] = Effect.fn("AcpRegistryCatalog.prepare")(
    function* (input) {
      const { index: registry } = yield* refreshRegistry();
      const agent = yield* findAgent(registry, input.agentId);
      const distribution = yield* compatibleDistribution(agent, "auto");
      if (distribution.kind === "binary") {
        // Only explicit command overrides may use PATH copies with different ACP capabilities.
        yield* withInstallPermit(agent.id)(
          installBinary(agent, distribution.binaryTarget!).pipe(
            Effect.tap(() => reservePreparedBinary(agent.id)),
          ),
        );
      } else {
        yield* withInstallPermit(agent.id)(
          useManagedPackage(agent, distribution.kind, distribution.packageName!, hostEnvironment),
        );
      }
      return {
        agentId: agent.id,
        version: agent.version,
        distribution: distribution.kind,
        prepared: true,
      } satisfies AcpRegistryPrepareResult;
    },
  );

  const validateLocalExecutable = (command: string) =>
    platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)
      ? Effect.fail(
          new AcpRegistryError({
            reason: "runner_unavailable",
            detail:
              "Local ACP commands launch without a shell. For a Windows batch wrapper, configure the underlying executable (for example node.exe) and pass the script path as an argument.",
          }),
        )
      : Effect.void;

  const inspect: AcpRegistryCatalog["Service"]["inspect"] = Effect.fn("AcpRegistryCatalog.inspect")(
    function* (settings, environment) {
      if (settings.source === "local") {
        const command = settings.commandPath.trim();
        if (!command) return { status: "unconfigured" } as const;
        const executable = yield* resolveExecutable(command, environment ?? hostEnvironment);
        if (executable !== undefined) yield* validateLocalExecutable(executable);
        return executable === undefined
          ? ({
              status: "missing_runner",
              version: null,
              distribution: "local",
            } as const)
          : ({ status: "ready", agentId: command, version: null, distribution: "local" } as const);
      }
      const agentId = settings.agentId.trim();
      if (agentId.length === 0) return { status: "unconfigured" } as const;
      const registry = yield* loadRegistry();
      const agent = registry.agents.find((candidate) => candidate.id === agentId);
      if (agent === undefined) return { status: "not_found", agentId } as const;
      const documentationUrl = agent.website ?? agent.repository;
      const distribution = resolveAcpRegistryDistribution({
        agent,
        preference: settings.distribution,
        platformTarget,
        commandOverride: settings.commandPath.trim() !== "",
      });
      if (distribution === undefined) {
        return { status: "unsupported", agentId, version: agent.version } as const;
      }

      const commandOverride = settings.commandPath.trim();
      const launchIdentity = registryLaunchIdentity({
        version: commandOverride.length > 0 ? null : agent.version,
        distribution,
        ...(commandOverride.length > 0 ? { commandOverride } : {}),
      });
      if (commandOverride.length > 0) {
        const available =
          (yield* resolveExecutable(commandOverride, environment ?? hostEnvironment)) !== undefined;
        return available
          ? ({
              status: "ready",
              agentId,
              version: null,
              distribution: distribution.kind,
              launchIdentity,
              ...(documentationUrl ? { documentationUrl } : {}),
            } as const)
          : ({
              status: "missing_runner",
              agentId,
              version: agent.version,
              distribution: distribution.kind,
              runner: commandOverride,
            } as const);
      }

      if (distribution.kind === "binary") {
        return yield* withInstallPermit(agent.id)(
          Effect.gen(function* () {
            const paths = binaryPaths(agent, distribution.binaryTarget!);
            if (paths === undefined) {
              return { status: "unsupported", agentId, version: agent.version } as const;
            }
            yield* consumePreparedBinaryReservation(agent.id);
            const exists = yield* fileSystem
              .exists(paths.executablePath)
              .pipe(Effect.orElseSucceed(() => false));
            // Any prepared version keeps the agent ready; resolve installs the current one on demand.
            if (!exists && !(yield* hasInstalledBinaryVersion(agent.id))) {
              return {
                status: "unprepared",
                agentId,
                version: agent.version,
                distribution: "binary",
              } as const;
            }
            if (exists) {
              yield* assertExecutableInRoot(paths.installRoot, paths.executablePath).pipe(
                Effect.mapError((cause) =>
                  isAcpRegistryError(cause)
                    ? cause
                    : new AcpRegistryError({
                        reason: "install_failed",
                        detail: `Could not validate cached ACP Registry agent ${agent.id}.`,
                        cause,
                      }),
                ),
              );
            }
            return {
              status: "ready",
              agentId,
              version: agent.version,
              distribution: "binary",
              launchIdentity,
              ...(documentationUrl ? { documentationUrl } : {}),
            } as const;
          }),
        );
      }

      const runner = packageManagerFor(distribution.kind)!;
      const available =
        (yield* resolveExecutable(runner, environment ?? hostEnvironment)) !== undefined;
      return available
        ? ({
            status: "ready",
            agentId,
            version: agent.version,
            distribution: distribution.kind,
            launchIdentity,
            ...(documentationUrl ? { documentationUrl } : {}),
          } as const)
        : ({
            status: "missing_runner",
            agentId,
            version: agent.version,
            distribution: distribution.kind,
            runner,
          } as const);
    },
  );

  const resolveWithRegistry = Effect.fn("AcpRegistryCatalog.resolveWithRegistry")(function* (
    settings: AcpRegistrySettings,
    cwd: string,
    environment: NodeJS.ProcessEnv | undefined,
    registry: AcpRegistryIndex,
  ) {
    const agentId = settings.agentId.trim();
    if (agentId.length === 0) {
      return yield* new AcpRegistryError({
        reason: "agent_not_configured",
        detail: "ACP Registry provider requires a registry agent ID.",
      });
    }
    const agent = yield* findAgent(registry, agentId);
    const distribution = yield* compatibleDistribution(
      agent,
      settings.distribution,
      settings.commandPath,
    );

    let command: string;
    let args: ReadonlyArray<string>;
    let commandBinDirectory: string | undefined;
    const effectiveEnvironment = environment ?? hostEnvironment;
    const commandOverride = settings.commandPath.trim();
    if (commandOverride.length > 0) {
      const resolvedOverride = yield* resolveExecutable(commandOverride, effectiveEnvironment);
      if (resolvedOverride === undefined) {
        return yield* new AcpRegistryError({
          reason: "runner_unavailable",
          detail: `ACP Registry agent ${agent.id} requires '${commandOverride}', but it is not available on this provider instance's PATH.`,
        });
      }
      command = resolvedOverride;
      args = distribution.args;
    } else if (distribution.kind === "npx" || distribution.kind === "uvx") {
      const installed = yield* withInstallPermit(agent.id)(
        useManagedPackage(
          agent,
          distribution.kind,
          distribution.packageName!,
          effectiveEnvironment,
          yield* Scope.Scope,
        ),
      );
      command = installed.executablePath;
      args = distribution.args;
      commandBinDirectory = installed.binDirectory;
    } else {
      const target = distribution.binaryTarget!;
      command = yield* withInstallPermit(agent.id)(
        installBinary(agent, target).pipe(
          Effect.tap(() => consumePreparedBinaryReservation(agent.id)),
        ),
      );
      args = distribution.args;
    }

    const baseSpawnEnvironment = {
      ...effectiveEnvironment,
      ...distribution.env,
    };
    const pathEnvironment =
      commandBinDirectory === undefined
        ? baseSpawnEnvironment
        : withPreferredPath(baseSpawnEnvironment, commandBinDirectory, platform);
    const spawnEnvironment =
      runtimeTempDir !== undefined && UNPACKING_AGENT_IDS.has(agent.id)
        ? yield* acquireRuntimeTempEnvironment(runtimeTempDir, pathEnvironment)
        : pathEnvironment;

    return {
      agent,
      distribution: distribution.kind,
      spawn: {
        command,
        args,
        cwd,
        env: spawnEnvironment,
      },
    } satisfies ResolvedAcpRegistryAgent;
  });

  // A cached index can pin a version whose archive was since removed upstream.
  const resolve: AcpRegistryCatalog["Service"]["resolve"] = Effect.fn("AcpRegistryCatalog.resolve")(
    function* (settings, cwd, environment) {
      if (settings.source === "local") {
        const executable = settings.commandPath.trim();
        if (!executable) {
          return yield* new AcpRegistryError({
            reason: "agent_not_configured",
            detail: "Local ACP provider requires an executable.",
          });
        }
        const env = environment ?? hostEnvironment;
        const command = yield* resolveExecutable(executable, env);
        if (command === undefined) {
          return yield* new AcpRegistryError({
            reason: "runner_unavailable",
            detail: "Local ACP executable is not available on this environment's PATH.",
          });
        }
        yield* validateLocalExecutable(command);
        const root = path.parse(command).root;
        // Resolve only the base so symlink/.. segments keep filesystem semantics.
        const absoluteCommand = path.isAbsolute(command)
          ? command
          : `${path.resolve(root)}${path.sep}${command.slice(root.length)}`;
        return {
          distribution: "local",
          spawn: {
            command: absoluteCommand,
            args: settings.commandArgs,
            cwd,
            env,
            shell: false,
          },
        } satisfies ResolvedAcpRegistryAgent;
      }
      const registry = yield* loadRegistry();
      return yield* resolveWithRegistry(settings, cwd, environment, registry).pipe(
        Effect.catchIf(
          (error) => error.reason === "download_failed",
          (error) =>
            Effect.gen(function* () {
              const { index: latest } = yield* refreshRegistry().pipe(Effect.mapError(() => error));
              const agentId = settings.agentId.trim();
              const identityIn = (index: AcpRegistryIndex) => {
                const agent = index.agents.find((candidate) => candidate.id === agentId);
                if (agent === undefined) return undefined;
                const distribution = resolveAcpRegistryDistribution({
                  agent,
                  preference: settings.distribution,
                  platformTarget,
                });
                return distribution === undefined
                  ? undefined
                  : registryLaunchIdentity({ version: agent.version, distribution });
              };
              if (identityIn(latest) === identityIn(registry)) return yield* error;
              return yield* resolveWithRegistry(settings, cwd, environment, latest);
            }),
        ),
      );
    },
  );

  const uninstallManagedBinary: AcpRegistryCatalog["Service"]["uninstallManagedBinary"] = (input) =>
    hostSettings
      .withSnapshot((settings) =>
        withInstallPermit(input.agentId)(
          Effect.gen(function* () {
            const safeAgentId = yield* decodeBoundedAgentId(input.agentId).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryError({
                    reason: "install_failed",
                    detail: "ACP Registry managed binary uninstall received an invalid agent ID.",
                    cause,
                  }),
              ),
            );
            const isReferenced = Object.values(settings.providerInstances).some((instance) => {
              if (
                instance.driver !== "acpRegistry" ||
                instance.config === null ||
                typeof instance.config !== "object"
              )
                return false;
              const config = instance.config as Record<string, unknown>;
              return (
                config.source !== "local" &&
                typeof config.agentId === "string" &&
                config.agentId.trim() === safeAgentId
              );
            });
            if (isReferenced) {
              yield* consumePreparedBinaryReservation(safeAgentId);
              return { agentId: safeAgentId, removed: false };
            }
            if (yield* hasPreparedBinaryReservation(safeAgentId)) {
              return { agentId: safeAgentId, removed: false };
            }
            const agentRoot = path.join(installsDirectory, safeAgentId);
            const existed = yield* fileSystem.exists(agentRoot).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryError({
                    reason: "install_failed",
                    detail: `Could not inspect the managed binary cache for ACP Registry agent ${safeAgentId}.`,
                    cause,
                  }),
              ),
            );
            if (!existed) return { agentId: safeAgentId, removed: false };

            let removed = false;
            yield* Effect.gen(function* () {
              for (const version of yield* fileSystem.readDirectory(agentRoot)) {
                if (version.startsWith(".")) continue;
                const versionRoot = path.join(agentRoot, version);
                for (const entry of yield* fileSystem.readDirectory(versionRoot)) {
                  if (!/^(darwin|linux|windows)-(aarch64|x86_64)(-musl)?$/u.test(entry)) continue;
                  yield* fileSystem.remove(path.join(versionRoot, entry), {
                    recursive: true,
                    force: true,
                  });
                  removed = true;
                }
                if ((yield* fileSystem.readDirectory(versionRoot)).length === 0)
                  yield* fileSystem.remove(versionRoot, { recursive: true });
              }
              if ((yield* fileSystem.readDirectory(agentRoot)).length === 0)
                yield* fileSystem.remove(agentRoot, { recursive: true });
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryError({
                    reason: "install_failed",
                    detail: `Could not remove managed binaries for ACP Registry agent ${safeAgentId}.`,
                    cause,
                  }),
              ),
            );
            return { agentId: safeAgentId, removed };
          }),
        ),
      )
      .pipe(
        Effect.catchTags({
          ServerSettingsError: (cause) =>
            new AcpRegistryError({
              reason: "install_failed",
              detail:
                "Could not read provider settings while checking managed ACP binary references.",
              cause,
            }),
        }),
      );

  return AcpRegistryCatalog.of({
    search,
    prepare,
    refreshIndex,
    invalidateIndex,
    inspect,
    resolve,
    uninstallManagedBinary,
  });
});
