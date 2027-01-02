// oxlint-disable effecttsgo/node-builtin-import -- Synchronous hashing keeps env values out of cache keys.
import * as NodeCrypto from "node:crypto";
export type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenance";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenance";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderVersionAdvisory } from "@t3tools/contracts/server";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { compareSemverVersions, satisfiesSemverRange } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { causeErrorTag } from "@t3tools/shared/observability";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "./collectStreamText.ts";
import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

const LATEST_VERSION_TIMEOUT_MS = 4_000;
const PROBE_TIMEOUT_MS = 10_000;
// Long enough for a slow tap fetch; a stalled one must not hold an update check forever.
const HOMEBREW_UPDATE_TIMEOUT_MS = 60_000;
// npm leaves a killed packument download in its cache's tmp dir, so registry probes are
// bounded by npm's own fetch-timeout instead of being killed.
const NPM_REGISTRY_PROBE_TIMEOUT = null;
const PROBE_MAX_BYTES = 256 * 1_024;
const WRAPPER_SCRIPT_MAX_BYTES = 16 * 1_024;
const PROVIDER_UPDATE_ACTION_TOAST_MESSAGE = "Install the update now or review provider settings.";

const MAINTENANCE_CAPABILITIES_CACHE_TTL = Duration.hours(1);

const compactEnv = (input: Record<string, Option.Option<string>>): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(input).flatMap(([key, value]) =>
      Option.match(value, {
        onNone: () => [],
        onSome: (resolved) => [[key, resolved]],
      }),
    ),
  );

const CommandLookupEnvConfig = Config.all({
  PATH: Config.String("PATH").pipe(Config.option),
  Path: Config.String("Path").pipe(Config.option),
  path: Config.String("path").pipe(Config.option),
  PATHEXT: Config.String("PATHEXT").pipe(Config.option),
}).pipe(Config.map(compactEnv));

const readCommandLookupEnv = CommandLookupEnvConfig.pipe(Effect.orElseSucceed(() => ({})));

export interface ProviderMaintenanceResolutionContext {
  readonly binaryPath: string;
  readonly resolvedCommandPath: string;
  readonly realCommandPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}

export type ProviderMaintenanceResolverServices =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

export interface ProviderMaintenanceCapabilitiesResolver {
  readonly resolve: (
    context: ProviderMaintenanceResolutionContext | null,
  ) => Effect.Effect<ProviderMaintenanceCapabilities, never, ProviderMaintenanceResolverServices>;
}

export interface PackageManagedProviderMaintenanceDefinition {
  readonly provider: ProviderDriverKind;
  readonly npmPackageName: string;
  readonly nativeUpdate: {
    readonly args: ReadonlyArray<string>;
    readonly isCommandPath?: (commandPath: string) => boolean;
    /** The updater cannot detect installs outside `isCommandPath`, so leave those manual-only. */
    readonly requiresCommandPath?: boolean;
    readonly env?:
      | NodeJS.ProcessEnv
      | ((context: ProviderMaintenanceResolutionContext) => NodeJS.ProcessEnv);
  } | null;
  /** The mise registry tool that installs this provider; unset keeps mise installs manual-only. */
  readonly mise?: MiseProviderTool;
}

export interface MiseProviderTool {
  readonly tool: string;
  /** False still claims the tool's installs, but keeps them manual-only. */
  readonly upgrade?: boolean;
}

const NpmLatestVersionResponse = Schema.Struct({
  version: Schema.optional(Schema.String),
});

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function quoteShellWord(word: string, platform: NodeJS.Platform): string {
  const safeWord = platform === "win32" ? /^[\w./:\\@=-]+$/ : /^[\w./:@=-]+$/;
  if (safeWord.test(word)) return word;
  return platform === "win32"
    ? `'${word.replace(/['\u2018-\u201b]/g, "$&$&")}'`
    : `'${word.replaceAll("'", "'\\''")}'`;
}

function quoteUpdateExecutable(executable: string, platform: NodeJS.Platform): string {
  const quoted = quoteShellWord(executable, platform);
  // Windows terminals default to PowerShell, where a quoted executable needs &.
  return platform === "win32" && quoted !== executable ? `& ${quoted}` : quoted;
}

export function makeProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly updateExecutable: string | null;
  readonly updateArgs: ReadonlyArray<string>;
  readonly updateLockKey: string | null;
  readonly updateCommand?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly latestVersion?: string | null;
  readonly lookupLatestVersion?: Effect.Effect<string | null>;
}): ProviderMaintenanceCapabilities {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  const update =
    input.updateExecutable === null || input.updateLockKey === null
      ? null
      : {
          command:
            input.updateCommand ??
            [
              quoteUpdateExecutable(input.updateExecutable, platform),
              ...input.updateArgs.map((arg) => quoteShellWord(arg, platform)),
            ].join(" "),
          executable: input.updateExecutable,
          args: input.updateArgs,
          lockKey: input.updateLockKey,
          ...(input.env ? { env: input.env } : {}),
        };
  return {
    provider: input.provider,
    packageName: input.packageName,
    update,
    ...("latestVersion" in input ? { latestVersion: input.latestVersion } : {}),
    ...(input.lookupLatestVersion ? { lookupLatestVersion: input.lookupLatestVersion } : {}),
  };
}

export function makeTargetedProviderUpdateAction(
  capabilities: ProviderMaintenanceCapabilities,
  version: string,
): ProviderMaintenanceCommandAction | null {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const update = capabilities.update;
  const packageName = capabilities.packageName;
  if (!update || !packageName) return null;
  if (
    !/^(?:npm-global:|bun-global$|pnpm-global$|vite-plus-global$|yarn-global$|volta$)/.test(
      update.lockKey,
    )
  )
    return null;
  const packageIndex = update.args.findIndex(
    (arg) => arg === `${packageName}@latest` || arg === packageName,
  );
  if (packageIndex < 0) return null;
  const args = update.args.map((arg, index) =>
    index === packageIndex ? `${packageName}@${version}` : arg,
  );
  const previous = update.args[packageIndex]!;
  const commandIndex = update.command.lastIndexOf(previous);
  const command =
    commandIndex < 0
      ? update.command
      : `${update.command.slice(0, commandIndex)}${packageName}@${version}${update.command.slice(commandIndex + previous.length)}`;
  return { ...update, args, command };
}

// pnpm 11 resolves `@latest` to the newest release older than `minimumReleaseAge`
// and exits 0, so a release advertised from the npm dist-tag would never install.
// An exact spec installs it and pnpm records it in `minimumReleaseAgeExclude`.
export function resolveLatestProviderUpdateAction(
  capabilities: ProviderMaintenanceCapabilities,
  latestVersion: string | null,
): ProviderMaintenanceCommandAction | null {
  const update = capabilities.update;
  if (update?.lockKey !== "pnpm-global" || latestVersion === null) return update;
  return makeTargetedProviderUpdateAction(capabilities, latestVersion) ?? update;
}

export function makeManualOnlyProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly installPath?: string;
  readonly lookupLatestVersion?: Effect.Effect<string | null>;
  readonly manualCommand?: string;
}): ProviderMaintenanceCapabilities {
  return {
    ...makeProviderMaintenanceCapabilities({
      provider: input.provider,
      packageName: input.packageName,
      updateExecutable: null,
      updateArgs: [],
      updateLockKey: null,
      ...(input.lookupLatestVersion
        ? { latestVersion: null, lookupLatestVersion: input.lookupLatestVersion }
        : {}),
    }),
    ...(input.installPath ? { installPath: input.installPath } : {}),
    ...(input.manualCommand ? { manualCommand: input.manualCommand } : {}),
  };
}

export function normalizeCommandPath(commandPath: string): string {
  return commandPath.replaceAll("\\", "/").toLowerCase();
}

/**
 * Vite+ shims live in `<VP_HOME>/bin`: `~/.vite-plus` by default,
 * `~/.local/share/vite-plus` with the XDG layout, and `%LOCALAPPDATA%\vite-plus`
 * on Windows.
 */
function isVitePlusGlobalCommandPath(commandPath: string): boolean {
  return /\/(?:\.vite-plus|\.local\/share\/vite-plus|appdata\/local\/vite-plus)\/bin\//.test(
    normalizeCommandPath(commandPath),
  );
}

function isBunGlobalCommandPath(commandPath: string): boolean {
  return /\/\.bun\/bin\/[^/]+$/.test(normalizeCommandPath(commandPath));
}

function isYarnGlobalCommandPath(commandPath: string): boolean {
  return /\/yarn\/(?:data\/)?global\/node_modules\//.test(normalizeCommandPath(commandPath));
}

/**
 * Paths mise owns. npm globals under mise's own Node belong to npm, which proves their prefix.
 * A command wrapper is a symlink to the `mise` binary, which dispatches on argv[0].
 */
function isMiseCommandPath(commandPath: string, env: NodeJS.ProcessEnv): boolean {
  const normalized = normalizeCommandPath(commandPath);
  const dir = (root: string | undefined, ...segments: ReadonlyArray<string>) =>
    root ? [normalizeCommandPath(root).replace(/\/+$/, ""), ...segments].join("/") : undefined;
  // `MISE_DATA_DIR` and friends move mise's layout off its usual `/mise/` paths.
  const installRoots = [
    dir(env.MISE_DATA_DIR, "installs"),
    dir(env.MISE_DATA_DIR, "i"),
    dir(env.MISE_SYSTEM_DATA_DIR, "installs"),
    dir(env.MISE_INSTALLS_DIR),
    dir(env.MISE_INSTALL_STORE_DIR),
    dir(env.MISE_SYSTEM_INSTALLS_DIR),
  ];
  const otherRoots = [
    dir(env.MISE_DATA_DIR, "shims"),
    dir(env.MISE_DATA_DIR, "command-wrappers"),
    dir(env.MISE_SYSTEM_DATA_DIR, "shims"),
  ];
  const under = (root: string | undefined) =>
    root !== undefined && normalized.startsWith(`${root}/`);
  return (
    (normalized.includes("/mise/installs/") && !normalized.includes("/mise/installs/node/")) ||
    normalized.includes("/mise/shims/") ||
    normalized.includes("/mise/command-wrappers/") ||
    installRoots.some((root) => under(root) && !under(dir(root, "node"))) ||
    otherRoots.some(under)
  );
}

/** A mise shim or command wrapper is a link to mise itself, wherever mise keeps its data. */
function isMiseExecutablePath(commandPath: string): boolean {
  return /(?:^|\/)mise(?:\.exe)?$/.test(normalizeCommandPath(commandPath));
}

/** The Nix store is read-only, so no updater can replace a CLI that lives there. */
export function isNixStoreCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).startsWith("/nix/store/");
}

const winGetClaudeCommandPath =
  /^[a-z]:\/(?:users\/[^/]+\/appdata\/local\/microsoft|program files(?: \(x86\))?)\/winget\/(?:links|packages\/anthropic\.claudecode_[^/]+)\/claude\.exe$/;

function isWinGetClaudeCommandPath(commandPath: string): boolean {
  return winGetClaudeCommandPath.test(normalizeCommandPath(commandPath));
}

const CHOCOLATEY_CLAUDE_PACKAGE_ID = "claude-code";

// Chocolatey's executable shim is not a symlink, so realpath cannot prove its owner.
const chocolateyClaudeCommandPath = /\/chocolatey\/(?:bin|lib\/claude-code\/tools)\/claude\.exe$/;

function isChocolateyClaudeCommandPath(commandPath: string, env: NodeJS.ProcessEnv): boolean {
  const normalized = normalizeCommandPath(commandPath);
  if (chocolateyClaudeCommandPath.test(normalized)) return true;
  const root = nonEmptyString(env.ChocolateyInstall);
  if (!root) return false;
  const prefix = normalizeCommandPath(root.replace(/[\\/]+$/, ""));
  return (
    normalized === `${prefix}/bin/claude.exe` ||
    normalized === `${prefix}/lib/claude-code/tools/claude.exe`
  );
}

/** `choco search --exact --limit-output` prints `<id>|<version>` for a match and nothing otherwise. */
function parseChocolateyLatestVersion(output: string, packageId: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const [id, version] = line.trim().split("|", 2);
    if (id?.toLowerCase() === packageId.toLowerCase()) return nonEmptyString(version);
  }
  return null;
}

function isPnpmGlobalCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/.local/share/pnpm/") ||
    normalized.includes("/library/pnpm/") ||
    normalized.includes("/local/share/pnpm/") ||
    normalized.includes("/appdata/local/pnpm/") ||
    normalized.includes("/pnpm/global/")
  );
}

export function npmGlobalPrefixFromCommandPath(
  realCommandPath: string,
  packageName: string,
): string | null {
  const slashPath = realCommandPath.replaceAll("\\", "/");
  const normalized = slashPath.toLowerCase();
  const packageSegment = `/lib/node_modules/${packageName.toLowerCase()}/`;
  const packageIndex = normalized.lastIndexOf(packageSegment);
  if (packageIndex < 0 || normalized.slice(0, packageIndex).includes("/node_modules/")) {
    return null;
  }
  // Mise tool layouts resemble npm globals; only globals under its Node install belong to npm.
  const miseTool = /\/mise\/installs\/([^/]+)\/[^/]+$/.exec(normalized.slice(0, packageIndex))?.[1];
  if (miseTool && miseTool !== "node") {
    return null;
  }
  return packageIndex === 0 ? "/" : slashPath.slice(0, packageIndex);
}

const HOMEBREW_KEG_PATTERN = /^(.*)\/(cellar|caskroom)\/([^/]+)\/[^/]+\//i;
export const HOMEBREW_UPDATE_LOCK_KEY = "homebrew";

export interface HomebrewOwnership {
  readonly kind: "formula" | "cask";
  readonly name: string;
  readonly prefix: string;
}

export function homebrewOwnershipFromCommandPath(
  realCommandPath: string,
): HomebrewOwnership | null {
  const match = HOMEBREW_KEG_PATTERN.exec(realCommandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  return {
    kind: match[2]!.toLowerCase() === "cellar" ? "formula" : "cask",
    name: match[3]!,
    prefix: match[1]!,
  };
}

const HomebrewInfoResponse = Schema.Struct({
  formulae: Schema.optional(
    Schema.Array(
      Schema.Struct({
        versions: Schema.optional(Schema.Struct({ stable: Schema.optional(Schema.String) })),
      }),
    ),
  ),
  casks: Schema.optional(Schema.Array(Schema.Struct({ version: Schema.optional(Schema.String) }))),
});

const decodeHomebrewInfo = Schema.decodeUnknownOption(Schema.fromJsonString(HomebrewInfoResponse));

export function parseHomebrewLatestVersion(
  infoJson: string,
  ownership: HomebrewOwnership,
): string | null {
  const decoded = decodeHomebrewInfo(infoJson);
  if (Option.isNone(decoded)) {
    return null;
  }
  const raw =
    ownership.kind === "formula"
      ? decoded.value.formulae?.[0]?.versions?.stable
      : decoded.value.casks?.[0]?.version?.split(",", 1)[0];
  const version = nonEmptyString(raw);
  return version === "latest" ? null : version;
}

const runProbe = Effect.fn("runProbe")(function* (
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  okExitCodes: ReadonlyArray<number> = [0],
  timeoutMs: number | null = PROBE_TIMEOUT_MS,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Callers may pass only PATH, so the server's AppImage runtime is removed here.
  const probeEnv = { ...stripAppImageRuntimeEnv(yield* HostProcess.Environment), ...env };
  const collect = Effect.gen(function* () {
    // Windows package managers are `.cmd` shims that need the shell.
    const resolved = yield* resolveSpawnCommand(command, args, { env: probeEnv, extendEnv: true });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        env: probeEnv,
        extendEnv: true,
        shell: resolved.shell,
      }),
    );
    yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
    // stderr is drained so a chatty tool cannot block on a full pipe.
    const [stdout, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: PROBE_MAX_BYTES }),
        child.exitCode,
        Stream.runDrain(child.stderr),
      ],
      { concurrency: "unbounded" },
    );
    return !okExitCodes.includes(Number(exitCode)) || stdout.truncated ? null : stdout.text;
  });
  return yield* collect.pipe(
    Effect.scoped,
    (scoped) =>
      timeoutMs === null
        ? scoped
        : scoped.pipe(
            Effect.timeoutOption(Duration.millis(timeoutMs)),
            Effect.map(Option.getOrNull),
          ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Maintenance probe failed", {
        command,
        subcommand: args[0],
        errorTag: causeErrorTag(cause),
      }).pipe(Effect.as(null)),
    ),
  );
});

const OutdatedEntry = Schema.Struct({ latest: Schema.optional(Schema.String) });
// npm lists a package as an array when a nested copy is outdated too. Every row has the same latest.
const decodeOutdated = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.Array(OutdatedEntry), OutdatedEntry])),
  ),
);
const outdatedLatest = (
  entry: typeof OutdatedEntry.Type | ReadonlyArray<typeof OutdatedEntry.Type> = [],
) => nonEmptyString(Arr.ensure(entry)[0]?.latest);
const GlobalPackageList = Schema.Struct({
  dependencies: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ version: Schema.optional(Schema.String) })),
  ),
});
const decodePnpmList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(GlobalPackageList)),
);
const decodeNpmList = Schema.decodeUnknownOption(Schema.fromJsonString(GlobalPackageList));

// Unlike the registry's latest tag, pnpm outdated respects minimumReleaseAge and its excludes.
const resolvePnpmGlobalLatestVersion = Effect.fn("resolvePnpmGlobalLatestVersion")(function* (
  packageName: string,
  env: NodeJS.ProcessEnv,
) {
  // Match the updater's pnpm and environment.
  const pnpmPath = yield* resolveCommandPath("pnpm", {
    env: { ...(yield* HostProcess.Environment), ...env },
  });
  if (!pnpmPath) return null;
  // Silent reporting keeps project package-manager warnings out of the JSON.
  const outdated = yield* runProbe(
    pnpmPath,
    ["outdated", "-g", "--reporter=silent", "--format", "json", packageName],
    env,
    // pnpm outdated exits 1 when updates are available.
    [0, 1],
  );
  const outdatedEntries = outdated ? Option.getOrUndefined(decodeOutdated(outdated)) : undefined;
  if (!outdatedEntries) return null;
  const latest = outdatedLatest(outdatedEntries[packageName]);
  if (latest) return latest;
  // An empty result means the installed version is still the eligible release.
  const listed = yield* runProbe(
    pnpmPath,
    ["ls", "-g", "--reporter=silent", "--depth", "0", "--json", packageName],
    env,
  );
  const listedEntries = listed ? Option.getOrUndefined(decodePnpmList(listed)) : undefined;
  return nonEmptyString(listedEntries?.[0]?.dependencies?.[packageName]?.version);
});

// Provider packages npm may own. Naming all of them costs one npm start, about a second on
// Windows, the same as naming one, so providers sharing a global prefix share a run.
const npmProviderPackageNames = new Set<string>();
const NPM_IGNORED_VARIABLE = /^(?:CLAUDE|ELECTRON_RUN_AS_NODE$)/i;
type NpmGlobalLatestVersions = ReadonlyMap<string, string | null>;
const npmGlobalLatestVersionRuns = new Map<
  string,
  Deferred.Deferred<Option.Option<NpmGlobalLatestVersions>>
>();

// Unlike `npm view`, `outdated` applies min-release-age, before and their excludes.
const runNpmGlobalLatestVersions = Effect.fn("runNpmGlobalLatestVersions")(function* (
  npmPath: string,
  npmPrefix: string,
  env: NodeJS.ProcessEnv,
  packageName: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Only installed packages, so a missing one cannot force the `ls` fallback.
  const others = yield* Effect.filter(
    Array.from(npmProviderPackageNames).filter((name) => name !== packageName),
    (name) =>
      Effect.forEach([path.join(npmPrefix, "lib"), npmPrefix], (root) =>
        fileSystem
          .exists(path.join(root, "node_modules", ...name.split("/"), "package.json"))
          .pipe(Effect.orElseSucceed(() => false)),
      ).pipe(Effect.map((found) => found.includes(true))),
  );
  const packageNames = [packageName, ...others];
  const versions = new Map<string, string | null>(packageNames.map((name) => [name, null]));
  const outdated = yield* runProbe(
    npmPath,
    ["outdated", "-g", "--prefix", npmPrefix, "--json", ...packageNames],
    env,
    // npm outdated exits 1 when updates are available.
    [0, 1],
    NPM_REGISTRY_PROBE_TIMEOUT,
  );
  const outdatedEntries = outdated ? Option.getOrUndefined(decodeOutdated(outdated)) : undefined;
  // npm prints failures such as an unreachable registry as `{"error": ...}`, also exiting 1.
  if (!outdatedEntries || "error" in outdatedEntries) return versions;
  for (const name of packageNames) {
    versions.set(name, outdatedLatest(outdatedEntries[name]));
  }
  // An empty result means the installed version is still the eligible release.
  const current = packageNames.filter((name) => versions.get(name) === null);
  if (current.length === 0) return versions;
  const listed = yield* runProbe(
    npmPath,
    ["ls", "-g", "--prefix", npmPrefix, "--depth", "0", "--json", ...current],
    env,
    // npm ls still prints the tree but exits 1 when other globals have problems.
    [0, 1],
  );
  const listedEntries = listed ? Option.getOrUndefined(decodeNpmList(listed)) : undefined;
  for (const name of current) {
    versions.set(name, nonEmptyString(listedEntries?.dependencies?.[name]?.version));
  }
  return versions;
});

const resolveNpmGlobalLatestVersion = Effect.fn("resolveNpmGlobalLatestVersion")(function* (
  packageName: string,
  npmPrefix: string,
  env: NodeJS.ProcessEnv,
  executable: string,
): Effect.fn.Return<string | null, never, ProviderMaintenanceResolverServices> {
  // Match the updater's npm and environment.
  const npmPath = yield* resolveCommandPath(executable, {
    env: { ...(yield* HostProcess.Environment), ...env },
  });
  if (!npmPath) return null;
  // Claude's driver sets its own variables and drops ELECTRON_RUN_AS_NODE; npm reads neither.
  const npmEnv = Object.entries(env).filter(([name]) => !NPM_IGNORED_VARIABLE.test(name));
  const key = [npmPath, npmPrefix, environmentCacheKey(Object.fromEntries(npmEnv))].join("\0");
  const versions = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const running = npmGlobalLatestVersionRuns.get(key);
      if (running) return { running };
      const own = Deferred.makeUnsafe<Option.Option<NpmGlobalLatestVersions>>();
      npmGlobalLatestVersionRuns.set(key, own);
      return { own };
    }),
    (claim) =>
      claim.own
        ? runNpmGlobalLatestVersions(npmPath, npmPrefix, env, packageName).pipe(Effect.asSome)
        : Deferred.await(claim.running),
    (claim, exit) =>
      claim.own
        ? Effect.sync(() => {
            if (npmGlobalLatestVersionRuns.get(key) === claim.own) {
              npmGlobalLatestVersionRuns.delete(key);
            }
          }).pipe(
            Effect.andThen(
              Deferred.succeed(claim.own, Exit.isSuccess(exit) ? exit.value : Option.none()),
            ),
          )
        : Effect.void,
  );
  // A run interrupted before answering, or one started before this package was known, retries.
  if (Option.isSome(versions) && versions.value.has(packageName)) {
    return versions.value.get(packageName) ?? null;
  }
  return yield* resolveNpmGlobalLatestVersion(packageName, npmPrefix, env, executable);
});

// npm names the tarball `${name}-${version}.tgz`, dropping a scope's `@` and its `/`.
function parseNpmPackVersion(stdout: string, packageName: string): string | null {
  const prefix = `${packageName.replace(/^@/, "").replace("/", "-")}-`;
  const filename = stdout.trim();
  if (!filename.startsWith(prefix) || !filename.endsWith(".tgz")) return null;
  const version = filename.slice(prefix.length, -".tgz".length);
  return version && !/\s/.test(version) ? version : null;
}

const decodeVitePlusCurrentEnv = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      node: Schema.Struct({
        source: Schema.String,
        bin_path: Schema.String,
        installed: Schema.Boolean,
      }),
    }),
  ),
);

// `vp i -g` installs through the npm beside Vite+'s managed Node, even under `vp env off`, and
// `vp env current` names that Node unless it reports a system one, which install does not use.
// Pack honours npm's min-release-age and `before`, which `npm view` ignores, and resolves
// `@latest` the way install does. `--json=false` keeps its output to the tarball name.
const resolveVitePlusInstallableLatestVersion = Effect.fn(
  "resolveVitePlusInstallableLatestVersion",
)(function* (packageName: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const path = yield* Path.Path;
  const current = yield* runProbe("vp", ["env", "current", "--json"], env);
  const node = current ? Option.getOrUndefined(decodeVitePlusCurrentEnv(current))?.node : undefined;
  if (!node?.installed || node.source === "system PATH" || !path.isAbsolute(node.bin_path)) {
    return null;
  }
  const npmPath = path.join(path.dirname(node.bin_path), platform === "win32" ? "npm.cmd" : "npm");
  const packed = yield* runProbe(
    npmPath,
    ["pack", "--dry-run", "--json=false", "--global", `${packageName}@latest`],
    env,
  );
  return packed ? parseNpmPackVersion(packed, packageName) : null;
});

// `bun outdated` has no JSON output; its `Latest` column is what `@latest` installs
// under minimumReleaseAge (marked `*`). `Update` is only the global package.json range.
function parseBunOutdatedLatestVersion(output: string, packageName: string): string | null {
  for (const line of output.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length === 6 && cells[1] === packageName) {
      return nonEmptyString(cells[4]?.replace(/ \*$/, ""));
    }
  }
  return null;
}

// bun rejects an exact pin to a release inside minimumReleaseAge, so the update stays `@latest`.
const resolveBunGlobalLatestVersion = Effect.fn("resolveBunGlobalLatestVersion")(function* (
  packageName: string,
  env: NodeJS.ProcessEnv,
) {
  // Match the updater's bun and environment.
  const bunPath = yield* resolveCommandPath("bun", {
    env: { ...(yield* HostProcess.Environment), ...env },
  });
  if (!bunPath) return null;
  // FORCE_COLOR=1 draws the table with box characters and splits versions with ANSI codes.
  const outdated = yield* runProbe(bunPath, ["outdated", "-g", packageName], {
    ...env,
    FORCE_COLOR: "0",
  });
  // A missing row reads the same whether bun is current or its registry failed, so npm decides.
  return outdated ? parseBunOutdatedLatestVersion(outdated, packageName) : null;
});

const MiseInstall = Schema.Struct({
  install_path: Schema.String,
  requested_version: Schema.optional(Schema.NullOr(Schema.String)),
  active: Schema.optional(Schema.Boolean),
});
const decodeMiseToolInstalls = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(MiseInstall)),
);
const decodeMiseInstalls = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(MiseInstall))),
);

/** The installs `mise ls --json --installed <tool>` lists, refusing any other tool's. */
function miseToolInstalls(
  listing: string,
  miseTool: string,
): ReadonlyArray<typeof MiseInstall.Type> {
  const installs = decodeMiseToolInstalls(listing);
  if (Option.isSome(installs)) return installs.value;
  const byTool = Option.getOrUndefined(decodeMiseInstalls(listing));
  return byTool && Object.keys(byTool).every((tool) => tool === miseTool)
    ? (byTool[miseTool] ?? [])
    : [];
}

/**
 * Null when mise does not own the executable. Upgrades need an active `latest` install of the
 * driver's fixed mise tool, launched through a shim or the `latest` link `mise upgrade` moves;
 * a fixed version's path would keep running the pruned binary, so it stays manual-only.
 */
export const resolveMiseProviderMaintenance = Effect.fn("resolveMiseProviderMaintenance")(
  function* (
    owner: { readonly provider: ProviderDriverKind; readonly packageName: string | null },
    mise: MiseProviderTool | undefined,
    context: ProviderMaintenanceResolutionContext,
  ) {
    const commandPaths = [context.resolvedCommandPath, context.realCommandPath];
    const isShim = isMiseExecutablePath(context.realCommandPath);
    const looksMise =
      isShim ||
      commandPaths.some((commandPath) => isMiseCommandPath(commandPath, context.env)) ||
      (yield* isMiseWrapperScript(context));
    const manual = (installPath: string) =>
      makeManualOnlyProviderMaintenanceCapabilities({ ...owner, installPath });
    const notOwned = (installPath: string) => (looksMise ? manual(installPath) : null);
    const commandName = normalizeCommandPath(context.resolvedCommandPath)
      .split("/")
      .at(-1)
      ?.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
    if (!mise) return notOwned(context.realCommandPath);
    const miseTool = mise.tool;
    // A shim runs whatever mise resolves for its own name, which must be the mapped tool's.
    if (isShim && commandName !== miseTool) return manual(context.realCommandPath);

    const fileSystem = yield* FileSystem.FileSystem;
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    const misePath =
      (yield* resolveCommandPath("mise", { env: context.env })) ??
      (isShim ? context.realCommandPath : null);
    if (!misePath) return notOwned(context.realCommandPath);
    // Asked even off mise's usual paths, since `MISE_DATA_DIR` can put installs anywhere.
    const which = nonEmptyString(yield* runProbe(misePath, ["which", miseTool], context.env));
    const resolvedPath = which ? yield* realPath(which) : null;
    // Through a shim T3 Code runs whatever mise resolves; otherwise the configured binary.
    const binaryPath = isShim ? resolvedPath : context.realCommandPath;
    if (!binaryPath) return manual(context.realCommandPath);
    const binary = normalizeCommandPath(binaryPath);
    const runsBinary = resolvedPath !== null && normalizeCommandPath(resolvedPath) === binary;
    const listing = yield* runProbe(
      misePath,
      ["ls", "--json", "--installed", miseTool],
      context.env,
    );
    if (!listing) return runsBinary ? manual(binaryPath) : notOwned(binaryPath);
    const isUnder = (path: string, dir: string) =>
      path.startsWith(`${normalizeCommandPath(dir).replace(/\/+$/, "")}/`);
    // An inactive or shadowed install is still mise's, even when `mise which` resolves another.
    const owning = yield* Effect.filter(miseToolInstalls(listing, miseTool), (install) =>
      realPath(install.install_path).pipe(
        Effect.map((installPath) => isUnder(binary, installPath)),
      ),
    );
    // `mise which` also resolves binaries from other tools, such as npm globals under mise's Node.
    if (owning.length === 0) return notOwned(binaryPath);
    if (!runsBinary) return manual(binaryPath);
    const install = owning.find(
      (candidate) => candidate.active === true && candidate.requested_version === "latest",
    );
    if (!install || mise.upgrade === false) return manual(binaryPath);
    if (!isShim) {
      // Keep the path's case: `realPath` needs it on case-sensitive filesystems.
      const toolDir = install.install_path
        .replaceAll("\\", "/")
        .replace(/\/+$/, "")
        .replace(/\/[^/]+$/, "");
      const latestDirs = [toolDir, yield* realPath(toolDir)].map((dir) => `${dir}/latest`);
      const resolved = normalizeCommandPath(context.resolvedCommandPath);
      if (!latestDirs.some((dir) => isUnder(resolved, dir))) return manual(binaryPath);
    }
    // `mise upgrade <short name>` skips a tool configured by its backend name, like `npm:<pkg>`.
    const configured = Option.getOrUndefined(
      decodeMiseInstalls(yield* runProbe(misePath, ["ls", "--json", "--installed"], context.env)),
    );
    const configuredTool =
      Object.entries(configured ?? {}).find(([, installs]) =>
        installs.some((candidate) => candidate.install_path === install.install_path),
      )?.[0] ?? miseTool;
    const args = ["upgrade", configuredTool];
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    const capabilities = makeProviderMaintenanceCapabilities({
      ...owner,
      updateExecutable: misePath,
      updateArgs: args,
      updateLockKey: "mise",
      updateCommand: ["mise", ...args].join(" "),
      platform: context.platform,
      // Mise read its config from this environment, so the upgrade runs in it too.
      env: context.env,
      // Settings such as `minimum_release_age` can hold mise behind the registry,
      // so only mise can say what it installs. It may go to the network, so ask lazily.
      latestVersion: null,
      lookupLatestVersion: runProbe(misePath, ["latest", miseTool], context.env).pipe(
        Effect.map((latest) => {
          const version = nonEmptyString(latest);
          return version && /^\S+$/.test(version) ? version : null;
        }),
        Effect.provideContext(services),
      ),
    });
    return {
      ...capabilities,
      latestVersionCacheKey: ["mise", misePath, miseTool, environmentCacheKey(context.env)].join(
        "\0",
      ),
      // The tool a shim runs, named as a launcher of its `latest` link names it.
      commandPath: maskVersionFolders(binary),
    };
  },
);

const decodeVitePlusConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ shimMode: Schema.optional(Schema.Unknown) })),
);

/** With `shimMode: "system_first"` (`vp env off`), a Vite+ shim runs the next same-named command on PATH. */
const followVitePlusSystemFirstShim = Effect.fn("followVitePlusSystemFirstShim")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  if (!isVitePlusGlobalCommandPath(context.resolvedCommandPath)) return context;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shimDir = path.dirname(context.resolvedCommandPath);
  const dataDir = path.dirname(shimDir);
  // Without VP_HOME, the XDG layout keeps shims in `~/.local/share/vite-plus` and config in `$XDG_CONFIG_HOME/vite-plus`.
  const home = context.env.VP_HOME
    ? undefined
    : /^(.*)\/\.local\/share\/vite-plus$/.exec(dataDir.replaceAll("\\", "/"))?.[1];
  const configPaths = [
    ...(home !== undefined
      ? [path.join(context.env.XDG_CONFIG_HOME || path.join(home, ".config"), "vite-plus")]
      : []),
    dataDir,
  ].map((dir) => path.join(dir, "config.json"));
  const config = yield* Effect.firstSuccessOf(
    configPaths.map((configPath) => fileSystem.readFileString(configPath)),
  ).pipe(Effect.orElseSucceed(() => ""));
  if (Option.getOrUndefined(decodeVitePlusConfig(config))?.shimMode !== "system_first") {
    return context;
  }
  return yield* resolveNextOnPath(context);
});

/** Omarchy's per-account dispatcher is a plain script that drops its folder from PATH and execs the next same-named command. */
const followOmarchyAccountDispatcher = Effect.fn("followOmarchyAccountDispatcher")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  // Omarchy 4.6.1 moved the dispatchers from ~/.local/share to ~/.local/state; its own scripts match this segment.
  if (!normalizeCommandPath(context.resolvedCommandPath).includes("/omarchy/agent-accounts/bin/")) {
    return context;
  }
  return yield* resolveNextOnPath(context);
});

/** Re-resolves the command with the resolved command's folder removed from PATH. */
const resolveNextOnPath = Effect.fn("resolveNextOnPath")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shimDir = path.dirname(context.resolvedCommandPath);
  const delimiter = context.platform === "win32" ? ";" : ":";
  const dirKey = (dir: string) => normalizeCommandPath(dir).replace(/\/+$/, "");
  const shimDirKey = dirKey(shimDir);
  const env = Object.fromEntries(
    Object.entries(context.env).map(([name, value]) => [
      name,
      name.toLowerCase() === "path" && value
        ? value
            .split(delimiter)
            .filter((entry) => dirKey(entry) !== shimDirKey)
            .join(delimiter)
        : value,
    ]),
  );
  const command = path.basename(context.resolvedCommandPath).replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
  const resolvedCommandPath = yield* resolveCommandPath(command, { env });
  if (!resolvedCommandPath) return context;
  const realCommandPath = yield* fileSystem
    .realPath(resolvedCommandPath)
    .pipe(Effect.orElseSucceed(() => resolvedCommandPath));
  return { ...context, resolvedCommandPath, realCommandPath };
});

export const resolvePackageManagedProviderMaintenance = Effect.fn(
  "resolvePackageManagedProviderMaintenance",
)(function* (
  definition: PackageManagedProviderMaintenanceDefinition,
  configuredContext: ProviderMaintenanceResolutionContext | null,
) {
  if (!configuredContext) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
    });
  }
  const context = yield* followVitePlusSystemFirstShim(
    yield* followOmarchyAccountDispatcher(configuredContext),
  );
  const manual = makeManualOnlyProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    installPath: context.realCommandPath,
  });
  const commandPaths = [context.resolvedCommandPath, context.realCommandPath];
  const packageName = definition.npmPackageName;
  // WinGet-managed claude update exits 0 without updating; T3 does not run winget upgrade.
  if (
    definition.provider === "claudeAgent" &&
    context.platform === "win32" &&
    commandPaths.some(isWinGetClaudeCommandPath)
  ) {
    return manual;
  }
  // Chocolatey's package directory is writable only by administrators, so an
  // unelevated server cannot run `choco upgrade`; `claude update` through the
  // shim installs a native copy elsewhere and leaves the shim's version alone.
  if (
    definition.provider === "claudeAgent" &&
    context.platform === "win32" &&
    commandPaths.some((commandPath) => isChocolateyClaudeCommandPath(commandPath, context.env))
  ) {
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      installPath: context.realCommandPath,
      manualCommand: "choco upgrade claude-code",
      lookupLatestVersion: runProbe(
        "choco",
        ["search", CHOCOLATEY_CLAUDE_PACKAGE_ID, "--exact", "--limit-output"],
        context.env,
      ).pipe(
        Effect.map((output) =>
          output ? parseChocolateyLatestVersion(output, CHOCOLATEY_CLAUDE_PACKAGE_ID) : null,
        ),
        Effect.provideContext(services),
      ),
    });
  }

  const mise = yield* resolveMiseProviderMaintenance(
    { provider: definition.provider, packageName },
    definition.mise,
    context,
  );
  if (mise) return mise;
  // After mise: a shim of a Nix-installed mise resolves into the store, yet its installs are writable.
  if (commandPaths.some(isNixStoreCommandPath)) {
    return manual;
  }
  const macPortsName = yield* resolveMacPortsOwner(context);
  if (macPortsName !== null) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      installPath: context.realCommandPath,
      ...(macPortsName ? { manualCommand: `sudo port upgrade ${macPortsName}` } : {}),
    });
  }

  const nativeUpdate = definition.nativeUpdate;
  const nativeEnv = nativeUpdate?.env;
  const native = nativeUpdate
    ? makeProviderMaintenanceCapabilities({
        provider: definition.provider,
        packageName,
        updateExecutable: context.resolvedCommandPath,
        updateArgs: nativeUpdate.args,
        updateLockKey: `${definition.provider}-native`,
        platform: context.platform,
        ...(nativeEnv
          ? { env: typeof nativeEnv === "function" ? nativeEnv(context) : nativeEnv }
          : {}),
      })
    : manual;
  // A native-looking launcher can still delegate to an npm-owned install.
  if (
    nativeUpdate?.isCommandPath &&
    commandPaths.some(nativeUpdate.isCommandPath) &&
    !npmGlobalPrefixFromCommandPath(context.realCommandPath, packageName)
  ) {
    return native;
  }
  // A `node_modules` path not proven below belongs to another package or a
  // project, so the provider's own updater could act on the wrong install.
  const fallback =
    nativeUpdate?.requiresCommandPath ||
    commandPaths.some((commandPath) => normalizeCommandPath(commandPath).includes("/node_modules/"))
      ? manual
      : native;
  if (commandPaths.some(isVitePlusGlobalCommandPath)) {
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    const capabilities = makeProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      updateExecutable: "vp",
      updateArgs: ["i", "-g", packageName],
      updateLockKey: "vite-plus-global",
      env: context.env,
      lookupLatestVersion: resolveVitePlusInstallableLatestVersion(
        packageName,
        context.env,
        context.platform,
      ).pipe(Effect.provideContext(services)),
    });
    return {
      ...capabilities,
      latestVersionCacheKey: [
        "vite-plus-global",
        packageName,
        environmentCacheKey(context.env),
      ].join("\0"),
    };
  }
  const bunCommand = commandPaths.find(isBunGlobalCommandPath);
  if (bunCommand) {
    const path = yield* Path.Path;
    // Without BUN_INSTALL, a service with XDG_CACHE_HOME can update a different global install.
    const env = { ...context.env, BUN_INSTALL: path.dirname(path.dirname(bunCommand)) };
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    return makeProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      updateExecutable: "bun",
      updateArgs: ["i", "-g", `${packageName}@latest`],
      updateLockKey: "bun-global",
      env,
      lookupLatestVersion: resolveBunGlobalLatestVersion(packageName, env).pipe(
        Effect.provideContext(services),
      ),
    });
  }
  if (commandPaths.some(isPnpmGlobalCommandPath)) {
    // pnpm 10 skips unapproved scripts; the approval flag requires 10.4+.
    const pnpmVersion = yield* runProbe("pnpm", ["--version"], context.env);
    const allowBuild =
      pnpmVersion !== null && satisfiesSemverRange(pnpmVersion, ">=10.4.0")
        ? [`--allow-build=${packageName}`]
        : [];
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    return makeProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      updateExecutable: "pnpm",
      updateArgs: ["add", "-g", ...allowBuild, `${packageName}@latest`],
      updateLockKey: "pnpm-global",
      env: context.env,
      lookupLatestVersion: resolvePnpmGlobalLatestVersion(packageName, context.env).pipe(
        Effect.provideContext(services),
      ),
    });
  }

  if (commandPaths.some(isYarnGlobalCommandPath)) {
    return makeProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      updateExecutable: "yarn",
      updateArgs: ["global", "add", `${packageName}@latest`],
      updateLockKey: "yarn-global",
      env: context.env,
    });
  }
  if (yield* isVoltaPackageInstall(context, packageName)) {
    return makeProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      updateExecutable: "volta",
      updateArgs: ["install", `${packageName}@latest`],
      updateLockKey: "volta",
      env: context.env,
    });
  }

  // npm proof outranks a containing Homebrew keg; Homebrew Node globals still belong to npm.
  const nvmProxy =
    context.platform === "win32" &&
    /\/\.shim\/[^/]+\.exe$/.test(normalizeCommandPath(context.realCommandPath));
  const npmPrefix = nvmProxy
    ? yield* resolveNvmWindowsNpmPrefix(context, packageName)
    : yield* resolveNpmGlobalPrefix(context, packageName);
  if (npmPrefix) {
    npmProviderPackageNames.add(packageName);
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    const npm = nvmProxy ? (yield* Path.Path).join(npmPrefix, "npm.cmd") : "npm";
    // npm 12 requires script approval to install native binaries; older npm only warns about the flag.
    const capabilities = makeProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName,
      updateExecutable: npm,
      updateArgs: [
        "install",
        "-g",
        "--prefix",
        npmPrefix,
        `--allow-scripts=${packageName}`,
        `${packageName}@latest`,
      ],
      updateLockKey: `npm-global:${normalizeCommandPath(npmPrefix)}`,
      env: context.env,
      // Inside min-release-age `@latest` installs an older release than the
      // registry's tag, so only npm's own answer is worth advertising.
      latestVersion: null,
      lookupLatestVersion: resolveNpmGlobalLatestVersion(
        packageName,
        npmPrefix,
        context.env,
        npm,
      ).pipe(Effect.provideContext(services)),
    });
    return {
      ...capabilities,
      latestVersionCacheKey: [
        "npm-global",
        normalizeCommandPath(npmPrefix),
        normalizeCommandPath(npm),
        packageName,
        environmentCacheKey(context.env),
      ].join("\0"),
    };
  }

  const homebrew = homebrewOwnershipFromCommandPath(context.realCommandPath);
  if (homebrew) {
    return (
      (yield* resolveHomebrewProviderMaintenance(
        { provider: definition.provider, packageName },
        homebrew,
        context,
      )) ?? fallback
    );
  }

  return fallback;
});

/**
 * `brew upgrade` capabilities once the keg's prefix is confirmed by a `brew`
 * that reports it as its own. Version checks defer `brew info` until needed.
 * Null when no `brew` is found or it owns another prefix.
 */
export const resolveHomebrewProviderMaintenance = Effect.fn("resolveHomebrewProviderMaintenance")(
  function* (
    input: { readonly provider: ProviderDriverKind; readonly packageName: string | null },
    homebrew: HomebrewOwnership,
    context: ProviderMaintenanceResolutionContext,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // PATH's brew comes first: wrappers such as Workbrew make the keg's own brew refuse direct
    // calls. GUI servers may lack Homebrew on PATH, so the keg's brew is the fallback.
    const kegBrewPath = path.join(homebrew.prefix, "bin", "brew");
    const candidates = new Set([
      yield* resolveCommandPath("brew", { env: context.env }),
      (yield* fileSystem.exists(kegBrewPath).pipe(Effect.orElseSucceed(() => false)))
        ? kegBrewPath
        : null,
    ]);
    let brewPath: string | null = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const brewPrefix = nonEmptyString(yield* runProbe(candidate, ["--prefix"], context.env));
      if (!brewPrefix) continue;
      const realBrewPrefix = yield* fileSystem
        .realPath(brewPrefix)
        .pipe(Effect.orElseSucceed(() => brewPrefix));
      if (normalizeCommandPath(realBrewPrefix) === normalizeCommandPath(homebrew.prefix)) {
        brewPath = candidate;
        break;
      }
    }
    if (!brewPath) {
      return null;
    }
    // A `version :latest` cask has no release to compare, so there is nothing to look up.
    const isUnversionedCask = normalizeCommandPath(context.realCommandPath).includes(
      `/caskroom/${homebrew.name.toLowerCase()}/latest/`,
    );
    const args =
      homebrew.kind === "cask" ? ["upgrade", "--cask", homebrew.name] : ["upgrade", homebrew.name];
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    return {
      ...makeProviderMaintenanceCapabilities({
        provider: input.provider,
        packageName: input.packageName,
        updateExecutable: brewPath,
        updateArgs: args,
        updateLockKey: HOMEBREW_UPDATE_LOCK_KEY,
        updateCommand: ["brew", ...args].join(" "),
        // Brew's release can lag npm; only its own channel can say what upgrade installs.
        latestVersion: null,
      }),
      ...(isUnversionedCask
        ? {}
        : {
            lookupLatestVersion: runProbe(
              brewPath,
              ["info", "--json=v2", homebrew.name],
              context.env,
            ).pipe(
              Effect.map((info) => (info ? parseHomebrewLatestVersion(info, homebrew) : null)),
              Effect.provideContext(services),
            ),
            // `brew info` reads local metadata that only `brew update` refreshes, as `brew upgrade`
            // does first. Every keg of this brew shares the one update lock, hence the one key.
            refreshLatestVersionSource: {
              key: ["homebrew-update", brewPath].join("\0"),
              lockKey: HOMEBREW_UPDATE_LOCK_KEY,
              run: Effect.gen(function* () {
                // Brew reports the opt-out itself, since brew.env can set it too.
                const config = yield* runProbe(brewPath, ["config"], context.env);
                if (config === null || config.includes("HOMEBREW_NO_AUTO_UPDATE: set")) return;
                yield* runProbe(
                  brewPath,
                  ["update", "--auto-update"],
                  context.env,
                  [0],
                  HOMEBREW_UPDATE_TIMEOUT_MS,
                );
              }).pipe(Effect.provideContext(services)),
            },
          }),
    };
  },
);

/** The command's text when it is small enough to be a wrapper script, else "". */
export const readWrapperScript = Effect.fn("readWrapperScript")(function* (commandPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const size = yield* fileSystem.stat(commandPath).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => Infinity),
  );
  if (size > WRAPPER_SCRIPT_MAX_BYTES) return "";
  return yield* fileSystem.readFileString(commandPath).pipe(Effect.orElseSucceed(() => ""));
});

const isMiseWrapperScript = Effect.fn("isMiseWrapperScript")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  const script = yield* readWrapperScript(context.realCommandPath);
  return script.startsWith("#!") && /\bmise\s+(?:x|exec)\b/.test(script);
});

/**
 * The port that installed the launcher or its target, "" when MacPorts owns it under an
 * unusable name or its registry cannot be read, or null when it does not. MacPorts prefixes
 * are root-owned and its Claude port disables `claude update`, so neither npm nor the native
 * updater can upgrade these installs.
 */
export const resolveMacPortsOwner = Effect.fn("resolveMacPortsOwner")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  if (context.platform === "win32") return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandPaths = [...new Set([context.resolvedCommandPath, context.realCommandPath])];
  // A MacPorts prefix holds `bin/port`, so every prefix containing a command path is an ancestor.
  const portPaths = new Set<string>();
  for (const commandPath of commandPaths) {
    for (let dir = path.dirname(commandPath); ; dir = path.dirname(dir)) {
      portPaths.add(path.join(dir, "bin", "port"));
      if (path.dirname(dir) === dir) break;
    }
  }
  for (const portPath of portPaths) {
    if (!(yield* fileSystem.exists(portPath).pipe(Effect.orElseSucceed(() => false)))) continue;
    const prefix = `${normalizeCommandPath(path.dirname(path.dirname(portPath)))}/`;
    const owned = commandPaths.filter((commandPath) =>
      normalizeCommandPath(commandPath).startsWith(prefix),
    );
    if (owned.length === 0) continue;
    const output = yield* runProbe(portPath, ["provides", ...owned], context.env);
    // A failed registry lookup is no proof that the files are free to update.
    if (output === null) return "";
    const name = /\bis provided by: (\S+)/.exec(output)?.[1];
    if (name !== undefined) return /^[\w.+-]+$/.test(name) ? name : "";
  }
  return null;
});

// Volta bin entries only identify its shim; the package image proves ownership.
// POSIX links point at `volta-shim`; Windows Volta 2 writes `volta run %~n0 %*` scripts.
const isVoltaPackageInstall = Effect.fn("isVoltaPackageInstall")(function* (
  context: ProviderMaintenanceResolutionContext,
  packageName: string,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const voltaHome = path.dirname(path.dirname(context.resolvedCommandPath));
  const packageDir = path.join(voltaHome, "tools", "image", "packages", ...packageName.split("/"));
  if (!(yield* fileSystem.exists(packageDir).pipe(Effect.orElseSucceed(() => false)))) {
    return false;
  }
  if (/^volta-shim(?:\.exe)?$/.test(path.basename(normalizeCommandPath(context.realCommandPath)))) {
    return true;
  }
  const script = (yield* readWrapperScript(context.realCommandPath))
    .replace(/\r\n/g, "\n")
    .replace(/\n$/, "");
  return (
    script === "@echo off\nvolta run %~n0 %*" ||
    script === '#!/bin/bash\nvolta run "$(basename $0)" "$@"'
  );
});

const decodeNpmManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.String, bin: Schema.Record(Schema.String, Schema.String) }),
  ),
);

// Whole-file matches of the wrappers npm's cmd-shim writes: a native binary, then a Node script.
// cmd-shim 9.0.2 moved the PATHEXT edit from the ELSE block to the launch line.
const NPM_CMD_SHIM_HEAD = String.raw`^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n`;
const NPM_CMD_SHIM_TARGET = String.raw`"%dp0%\\(node_modules\\[^"%\n]+)" +%\*\n$`;
const NPM_CMD_SHIMS = [
  new RegExp(NPM_CMD_SHIM_HEAD + NPM_CMD_SHIM_TARGET),
  new RegExp(
    NPM_CMD_SHIM_HEAD +
      String.raw`\nIF EXIST "%dp0%\\node\.exe" \(\n  SET "_prog=%dp0%\\node\.exe"\n\) ELSE \(\n  SET "_prog=node"\n` +
      String.raw`(?:  SET PATHEXT=%PATHEXT:;\.JS;=;%\n)?\)\n\n` +
      String.raw`endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & (?:set PATHEXT=%PATHEXT:;\.JS;=;% & )?"%_prog%" +` +
      NPM_CMD_SHIM_TARGET,
  ),
];

function parseNpmCmdShimTarget(wrapper: string): string | null {
  const text = wrapper.replaceAll("\r\n", "\n");
  for (const shim of NPM_CMD_SHIMS) {
    const target = shim.exec(text)?.[1];
    if (target) return target;
  }
  return null;
}

// NVM for Windows 2.x hard-links each CLI to proxy.exe. Its sibling node shim selects
// the same version for this working directory, even with a separate install root.
const resolveNvmWindowsNpmPrefix = Effect.fn("resolveNvmWindowsNpmPrefix")(
  function* (context: ProviderMaintenanceResolutionContext, packageName: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { dir, base, name } = path.parse(context.realCommandPath);
    if (path.basename(context.resolvedCommandPath).toLowerCase() !== base.toLowerCase()) {
      return null;
    }
    const proxy = yield* fs.lstat(path.join(dir, "..", "proxy.exe"));
    const cli = yield* fs.stat(context.realCommandPath);
    const ino = Option.getOrNull(proxy.ino);
    if (!ino || cli.dev !== proxy.dev || Option.getOrNull(cli.ino) !== ino) return null;

    const node = path.join(dir, "node.exe");
    if ((yield* fs.lstat(node)).type !== "File") return null;
    const version = yield* runProbe(node, ["--nvm-shim-version"], context.env);
    if (!version || !satisfiesSemverRange(version, ">=2.0.0")) return null;
    const active = nonEmptyString(yield* runProbe(node, ["-p", "process.execPath"], context.env));
    if (!active || !path.isAbsolute(active) || path.basename(active).toLowerCase() !== "node.exe") {
      return null;
    }
    if ((yield* fs.lstat(active)).type !== "File") return null;
    const prefix = path.dirname(active);
    // The proxy tries .exe before .cmd. A leftover npm wrapper alone cannot prove ownership.
    if (yield* fs.exists(path.join(prefix, base))) return null;
    const wrapper = yield* readWrapperScript(path.join(prefix, `${name}.cmd`));
    const target = parseNpmCmdShimTarget(wrapper);
    if (!target) return null;
    const pkg = path.join(prefix, "node_modules", ...packageName.split("/"));
    const manifest = Option.getOrNull(
      decodeNpmManifest(yield* fs.readFileString(path.join(pkg, "package.json"))),
    );
    if (manifest?.name !== packageName) return null;
    const bin = manifest.bin[name];
    if (!bin) return null;
    const actual = normalizeCommandPath(
      yield* fs.realPath(path.join(prefix, ...target.split("\\"))),
    );
    return actual.startsWith(normalizeCommandPath(pkg) + "/") &&
      actual === normalizeCommandPath(path.join(pkg, bin))
      ? prefix
      : null;
  },
  Effect.orElseSucceed(() => null),
);

const resolveNpmGlobalPrefix = Effect.fn("resolveNpmGlobalPrefix")(function* (
  context: ProviderMaintenanceResolutionContext,
  packageName: string,
) {
  const fromRealPath = npmGlobalPrefixFromCommandPath(context.realCommandPath, packageName);
  if (fromRealPath) {
    return fromRealPath;
  }
  if ((yield* HostProcess.Platform) !== "win32") {
    return null;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (file: string) => fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
  const hasManifest = (prefix: string) =>
    exists(path.join(prefix, "node_modules", ...packageName.split("/"), "package.json"));
  // Windows npm shims sit beside node_modules; POSIX project checkouts can mimic this layout.
  // npm writes only `<name>`, `<name>.cmd` and `<name>.ps1`, so it never updates an .exe beside them.
  const shimDir = path.dirname(context.resolvedCommandPath);
  const isNpmShim = /^(?:\.cmd|\.ps1)?$/i.test(path.extname(context.resolvedCommandPath));
  if (isNpmShim && (yield* hasManifest(shimDir))) {
    return shimDir;
  }
  // A native binary sits below `<prefix>\node_modules\<pkg>\`. Only a global install also has
  // npm's root shim; a project dependency keeps its shims in node_modules\.bin.
  const packageIndex = context.realCommandPath
    .replaceAll("\\", "/")
    .toLowerCase()
    .indexOf(`/node_modules/${packageName.toLowerCase()}/`);
  if (packageIndex <= 0) {
    return null;
  }
  const prefix = context.realCommandPath.slice(0, packageIndex);
  const commandName = path.parse(context.realCommandPath).name;
  const hasRootShim = yield* exists(path.join(prefix, `${commandName}.cmd`));
  return hasRootShim && (yield* hasManifest(prefix)) ? prefix : null;
});

export function makePackageManagedProviderMaintenanceResolver(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilitiesResolver {
  npmProviderPackageNames.add(definition.npmPackageName);
  return {
    resolve: (context) => resolvePackageManagedProviderMaintenance(definition, context),
  };
}

function makeManualProviderMaintenanceCapabilities(
  provider: ProviderDriverKind,
): ProviderMaintenanceCapabilities {
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });
}

const decodeNpmViewVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Schema.String, Schema.Tuple([Schema.String])])),
);

function environmentCacheKey(env: NodeJS.ProcessEnv): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(Object.entries(env).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    )
    .digest("hex");
}

const withConfiguredNpmVersionLookup = Effect.fn("withConfiguredNpmVersionLookup")(function* (
  capabilities: ProviderMaintenanceCapabilities,
  npmCacheDir: string | undefined,
) {
  const packageName = capabilities.packageName;
  if (!packageName || capabilities.latestVersion !== undefined) {
    return capabilities;
  }
  const env = {
    ...stripAppImageRuntimeEnv(yield* HostProcess.Environment),
    ...capabilities.update?.env,
  };
  const npmPath = yield* resolveCommandPath("npm", { env });
  if (!npmPath) return capabilities;
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const path = yield* Path.Path;
  // `npm view` downloads the whole packument into its cache's tmp directory and a killed npm
  // leaves it there. A cache only T3 writes to can drop that directory without touching another
  // npm run's files, and lasting across lookups lets npm revalidate instead of re-downloading.
  const cacheDir = npmCacheDir && path.join(npmCacheDir, encodeURIComponent(packageName));
  const lookup = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* runProbe(
      npmPath,
      ["view", "--global", "--json", `${packageName}@latest`, "version"],
      cacheDir ? { ...env, npm_config_cache: cacheDir } : env,
      [0],
      NPM_REGISTRY_PROBE_TIMEOUT,
    ).pipe(
      Effect.onInterrupt(() =>
        cacheDir
          ? Effect.ignore(
              fileSystem.remove(path.join(cacheDir, "_cacache", "tmp"), {
                recursive: true,
                force: true,
              }),
            )
          : Effect.void,
      ),
    );
  }).pipe(
    Effect.map((stdout) => {
      const value = stdout ? Option.getOrNull(decodeNpmViewVersion(stdout.trim())) : null;
      return nonEmptyString(typeof value === "string" ? value : value?.[0]);
    }),
    Effect.tap((version) =>
      version === null
        ? Effect.logWarning("Configured npm version lookup failed", { packageName })
        : Effect.void,
    ),
    Effect.provideContext(services),
  );
  return {
    ...capabilities,
    // npm owns registry, scoped auth and proxy configuration; failure must not retry public npm.
    latestVersion: null,
    latestVersionCacheKey: [
      "configured-npm",
      npmPath,
      packageName,
      environmentCacheKey(env),
      installerLatestVersionKey(capabilities) ?? "",
    ].join("\0"),
    lookupLatestVersion: capabilities.lookupLatestVersion
      ? capabilities.lookupLatestVersion.pipe(
          Effect.filterOrElse(
            (version) => version !== null,
            () => lookup,
          ),
        )
      : lookup,
  };
});

const maskVersionFolders = (commandPath: string) =>
  commandPath
    .split("/")
    .map((segment) => (/\d+\.\d+/.test(segment) ? "*" : segment))
    .join("/");

/**
 * Names an installation alike across T3 servers and the versions it updates through: the real
 * file past links and PATH wrappers, with version folders masked, since an update re-points a
 * link to a new one (`claude/versions/X`, Homebrew's `Cellar/<formula>/X`, Codex `releases/X`).
 * An npm global updates in place, and its prefix can sit in a Node version's folder.
 */
const installationName = Effect.fn("installationName")(function* (
  packageName: string | null,
  configuredContext: ProviderMaintenanceResolutionContext,
) {
  const context = yield* followVitePlusSystemFirstShim(
    yield* followOmarchyAccountDispatcher(configuredContext),
  );
  const commandPath = normalizeCommandPath(context.realCommandPath);
  return packageName && npmGlobalPrefixFromCommandPath(context.realCommandPath, packageName)
    ? commandPath
    : maskVersionFolders(commandPath);
});

export const resolveProviderMaintenanceCapabilitiesEffect = Effect.fn(
  "resolveProviderMaintenanceCapabilitiesEffect",
)(
  function* (
    resolver: ProviderMaintenanceCapabilitiesResolver,
    options?: {
      readonly binaryPath?: string | null;
      readonly env?: NodeJS.ProcessEnv;
      /** Where configured npm lookups keep their npm cache, apart from the user's. */
      readonly npmCacheDir?: string;
    },
  ) {
    const binaryPath = nonEmptyString(options?.binaryPath);
    if (!binaryPath) {
      return yield* resolver.resolve(null);
    }

    const env = options?.env ?? (yield* readCommandLookupEnv);
    const resolvedCommandPath = yield* resolveCommandPath(binaryPath, { env });
    if (!resolvedCommandPath) {
      return yield* resolver.resolve(null);
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const realCommandPath = yield* fileSystem
      .realPath(resolvedCommandPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (!realCommandPath) {
      return yield* resolver.resolve(null);
    }
    const context = {
      binaryPath,
      resolvedCommandPath,
      realCommandPath,
      env,
      platform: yield* HostProcess.Platform,
    };
    const resolved = yield* resolver.resolve(context);
    const update = resolved.update;
    // The updater runs in the server's environment, which can lack the package manager that
    // installed the provider.
    const canRunUpdate =
      update === null ||
      (yield* resolveCommandPath(update.executable, {
        env: { ...stripAppImageRuntimeEnv(yield* HostProcess.Environment), ...update.env },
      })) !== null;
    const capabilities = canRunUpdate
      ? resolved
      : makeManualOnlyProviderMaintenanceCapabilities({
          provider: resolved.provider,
          packageName: resolved.packageName,
          installPath: realCommandPath,
        });
    return {
      ...capabilities,
      commandPath:
        capabilities.commandPath ?? (yield* installationName(capabilities.packageName, context)),
    };
  },
  (effect, _resolver, options) =>
    Effect.flatMap(effect, (capabilities) =>
      withConfiguredNpmVersionLookup(capabilities, options?.npmCacheDir),
    ),
);

export const makeCachedProviderMaintenanceResolution = Effect.fn(
  "makeCachedProviderMaintenanceResolution",
)(function* (resolve: Effect.Effect<ProviderMaintenanceCapabilities>) {
  const cache = yield* Cache.make({
    capacity: 1,
    timeToLive: MAINTENANCE_CAPABILITIES_CACHE_TTL,
    // A fresh check must see installers added or removed since the last PATH lookup.
    lookup: () => resolve.pipe(Effect.provideService(CommandResolutionCache, new Map())),
  });
  const cached = Cache.get(cache, undefined);
  return (options?: { readonly fresh?: boolean }) =>
    options?.fresh ? Cache.invalidate(cache, undefined).pipe(Effect.andThen(cached)) : cached;
});

function manualUpdateMessage(latestVersion: string, installPath: string | undefined): string {
  return installPath
    ? `Version ${latestVersion} is out. T3 Code runs ${installPath}; update it with the app or tool that installed it.`
    : `Version ${latestVersion} is out. Update it with the app or tool that installed it.`;
}

function deriveVersionAdvisory(input: {
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
  readonly capabilities: ProviderMaintenanceCapabilities;
}): Pick<ServerProviderVersionAdvisory, "status" | "message"> {
  if (!input.currentVersion) {
    return { status: "unknown", message: null };
  }
  if (!input.latestVersion) {
    return { status: "unknown", message: null };
  }
  if (
    (input.capabilities.compareVersions ?? compareSemverVersions)(
      input.currentVersion,
      input.latestVersion,
    ) < 0
  ) {
    return {
      status: "behind_latest",
      message:
        input.capabilities.update === null && !input.capabilities.managedUpdate
          ? manualUpdateMessage(input.latestVersion, input.capabilities.installPath)
          : PROVIDER_UPDATE_ACTION_TOAST_MESSAGE,
    };
  }
  return { status: "current", message: null };
}

export function createProviderVersionAdvisory(input: {
  readonly driver: ProviderDriverKind;
  readonly currentVersion: string | null;
  readonly latestVersion?: string | null;
  readonly checkFailed?: boolean;
  readonly checkedAt?: string | null;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
}): ServerProviderVersionAdvisory {
  const capabilities =
    input.maintenanceCapabilities ?? makeManualProviderMaintenanceCapabilities(input.driver);
  const latestVersion = input.latestVersion ?? null;
  const advisory = deriveVersionAdvisory({
    currentVersion: input.currentVersion,
    latestVersion,
    capabilities,
  });

  return {
    status: advisory.status,
    currentVersion: input.currentVersion,
    latestVersion,
    updateCommand:
      resolveLatestProviderUpdateAction(capabilities, latestVersion)?.command ??
      capabilities.manualCommand ??
      null,
    canUpdate: capabilities.update !== null || capabilities.managedUpdate !== undefined,
    canInstallVersion: makeTargetedProviderUpdateAction(capabilities, "0.0.0") !== null,
    ...(input.checkFailed ? { checkFailed: true } : {}),
    checkedAt: input.checkedAt ?? null,
    message: advisory.message,
  };
}

/**
 * Asks a vendor for its latest version, or null without an answer. A dropped or stalled request
 * gets one immediate second try; a refusal such as a 403 does not, since it would repeat.
 */
export const lookUpLatestVersion = <E, R>(
  request: Effect.Effect<string | null, E, R>,
): Effect.Effect<string | null, never, R> =>
  request.pipe(
    // The deadline covers the body too: headers can arrive before it stalls.
    Effect.timeout(LATEST_VERSION_TIMEOUT_MS),
    Effect.retry({
      times: 1,
      while: (error) =>
        Cause.isTimeoutError(error) ||
        (HttpClientError.isHttpClientError(error) &&
          (error.reason._tag === "TransportError" ||
            // A connection lost mid-body is a DecodeError too; only bad JSON is a SyntaxError.
            (error.reason._tag === "DecodeError" && !(error.reason.cause instanceof SyntaxError)))),
    }),
    Effect.orElseSucceed(() => null),
  );

const fetchNpmLatestVersion = Effect.fn("fetchNpmLatestVersion")(function* (packageName: string) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(
    `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
  ).pipe(HttpClientRequest.setHeader("accept", "application/json"));
  return yield* client.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(NpmLatestVersionResponse)),
    Effect.map((payload) => nonEmptyString(payload.version)),
    lookUpLatestVersion,
  );
});

/**
 * The installer's own answer is cached apart from the npm registry entry. A
 * manual-only install has no command to key on, so its executable stands in.
 */
function installerLatestVersionKey(capabilities: ProviderMaintenanceCapabilities) {
  if (!capabilities.lookupLatestVersion) return null;
  if (capabilities.latestVersionCacheKey) return capabilities.latestVersionCacheKey;
  const update = capabilities.update;
  if (update) return [update.lockKey, update.executable, ...update.args].join("\0");
  return capabilities.installPath
    ? ["manual", capabilities.installPath].join("\0")
    : capabilities.packageName && `npm-registry\0${capabilities.packageName}`;
}

export function latestProviderVersionCacheKeys(
  capabilities: ProviderMaintenanceCapabilities,
): ReadonlyArray<string> {
  return [capabilities.packageName, installerLatestVersionKey(capabilities)].filter(
    (key) => key !== null,
  );
}

/** The package whose npm registry entry answers when this install's own installer cannot. */
const npmFallbackPackage = (capabilities: ProviderMaintenanceCapabilities) =>
  capabilities.latestVersion === undefined ? capabilities.packageName : null;

export const resolveLatestProviderVersion = Effect.fn("resolveLatestProviderVersion")(function* (
  maintenanceCapabilities: ProviderMaintenanceCapabilities,
) {
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const installerKey = installerLatestVersionKey(maintenanceCapabilities);
  if (installerKey && maintenanceCapabilities.lookupLatestVersion) {
    const installable = yield* latestVersions.cached(
      installerKey,
      maintenanceCapabilities.lookupLatestVersion,
    );
    if (installable !== null) return installable;
  }
  const npmPackage = npmFallbackPackage(maintenanceCapabilities);
  return npmPackage
    ? yield* latestVersions.cached(npmPackage, fetchNpmLatestVersion(npmPackage))
    : (maintenanceCapabilities.latestVersion ?? null);
});

const lastKnownProviderVersion = Effect.fn("lastKnownProviderVersion")(function* (
  capabilities: ProviderMaintenanceCapabilities,
) {
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  // Installer history goes first so an older npm entry cannot mask a newer installer version.
  const installerKey = installerLatestVersionKey(capabilities);
  const installable = installerKey ? yield* latestVersions.lastKnown(installerKey) : null;
  if (installable !== null) return installable;
  const npmPackage = npmFallbackPackage(capabilities);
  return npmPackage ? yield* latestVersions.lastKnown(npmPackage) : null;
});

export const invalidateLatestProviderVersion = Effect.fn("invalidateLatestProviderVersion")(
  function* (maintenanceCapabilities: ProviderMaintenanceCapabilities) {
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    yield* Effect.forEach(
      latestProviderVersionCacheKeys(maintenanceCapabilities),
      latestVersions.invalidate,
      { discard: true },
    );
  },
);

export const enrichProviderSnapshotWithVersionAdvisory = Effect.fn(
  "enrichProviderSnapshotWithVersionAdvisory",
)(function* (
  snapshot: ServerProvider,
  maintenanceCapabilities?: ProviderMaintenanceCapabilities,
  options?: {
    readonly enableProviderUpdateChecks?: boolean | undefined;
    readonly fallbackToStale?: boolean | undefined;
  },
) {
  const capabilities =
    maintenanceCapabilities ?? makeManualProviderMaintenanceCapabilities(snapshot.driver);
  const currentVersion =
    snapshot.installedVersion !== undefined ? snapshot.installedVersion : snapshot.version;
  const shouldResolveLatestVersion =
    options?.enableProviderUpdateChecks !== false &&
    snapshot.enabled &&
    snapshot.installed &&
    Boolean(currentVersion);
  if (!shouldResolveLatestVersion) {
    return {
      ...snapshot,
      versionAdvisory: createProviderVersionAdvisory({
        driver: snapshot.driver,
        currentVersion,
        checkedAt: snapshot.checkedAt,
        maintenanceCapabilities: capabilities,
      }),
    };
  }

  const liveVersion = yield* resolveLatestProviderVersion(capabilities);
  const latestVersion =
    liveVersion === null && options?.fallbackToStale !== false
      ? yield* lastKnownProviderVersion(capabilities)
      : liveVersion;
  // An install T3 Code has no source to ask about was never checked, which is not a failure.
  const canCheck = Boolean(
    installerLatestVersionKey(capabilities) || npmFallbackPackage(capabilities),
  );
  return {
    ...snapshot,
    versionAdvisory: createProviderVersionAdvisory({
      driver: snapshot.driver,
      currentVersion,
      latestVersion,
      checkFailed: canCheck && liveVersion === null,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      maintenanceCapabilities: capabilities,
    }),
  };
});
