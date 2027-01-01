import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { resolveCommandPath, resolveCommandPaths } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { runningExecutables } from "../cloud/pinnedRuntime.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";

// A non-semver installed version counts any other release as an update.
const isNewer = (candidate: string, current: string) =>
  parseSemver(candidate) && parseSemver(current)
    ? compareSemverVersions(candidate, current) > 0
    : candidate !== current;

/**
 * Picks the release a managed installation's `start` downloads. A fresh install
 * gets T3 Code's pinned release; an existing one moves to the newest known
 * release above it. Null means nothing newer is known, so `start` re-checks the
 * installed runtime instead of downgrading it.
 */
export function selectManagedRelease<Release extends { readonly version: string }>(
  installedVersion: string | null,
  pinned: Release | null,
  upstream: Release | null,
): Release | null {
  if (installedVersion === null) return pinned;
  let selected: Release | null = null;
  for (const candidate of [pinned, upstream]) {
    if (candidate && isNewer(candidate.version, selected?.version ?? installedVersion)) {
      selected = candidate;
    }
  }
  return selected;
}

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CODEX = ProviderDriverKind.make("codex");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const usesManagedSetup = Schema.is(Schema.Struct({ setupMode: Schema.Literal("managed") }));

export function isAntigravityCli(...candidates: ReadonlyArray<string>) {
  return candidates.some((candidate) =>
    /^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/iu.test(candidate.split(/[\\/]/u).at(-1) ?? ""),
  );
}

const searchesPath = (command: string, platform: NodeJS.Platform) =>
  !command.includes("/") && !(platform === "win32" && command.includes("\\"));

/** Antigravity skips empty PATH entries. The other CLIs read them as the current folder. */
export const withoutEmptyPathEntries = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  platform === "win32" ? env : { PATH: env.PATH?.split(":").filter(Boolean).join(":") };

/**
 * Executables a command can mean, in PATH order up to the first that `until` accepts. Not cached: a
 * stale hit or miss can hide the executable a new process would start.
 */
export const commandCandidates = Effect.fn("commandCandidates")(function* (
  command: string,
  env: NodeJS.ProcessEnv,
  until: (match: string) => boolean,
) {
  if (searchesPath(command, yield* HostProcess.Platform))
    return yield* resolveCommandPaths(command, { env, until });
  const resolved = yield* resolveCommandPath(command, { env });
  return resolved === null ? [] : [resolved];
});

/**
 * Executables that provider instances start without a managed lease, as configured and as found on
 * their PATH. Null when a bare command depends on a secret PATH, which only the registry can read.
 */
export const customBinaryPaths = Effect.fn("customBinaryPaths")(function* (
  instances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const paths: Array<string> = [];
  // Codex has a default instance even when settings name none.
  const entries = { [defaultInstanceIdForDriver(CODEX)]: { driver: CODEX }, ...instances };
  for (const { driver, config, environment } of Object.values<ProviderInstanceConfig>(entries)) {
    const configured = hasBinaryPath(config) ? config.binaryPath.trim() : "";
    const binaryPath = expandHomePath(configured || (driver === CODEX ? "codex" : ""), home);
    if (!binaryPath) continue;
    // Managed Codex starts T3 Code's own executable and only carries the default name. A custom path
    // still counts: turning managed setup off keeps it, and Codex then starts from it.
    if (driver === CODEX && binaryPath === "codex" && usesManagedSetup(config)) continue;
    const hasSecretPath = environment?.some(
      ({ name, value }) =>
        (platform === "win32" ? name.toUpperCase() : name) === "PATH" && typeof value !== "string",
    );
    if (hasSecretPath && searchesPath(binaryPath, platform)) return null;
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
    );
    // Antigravity skips PATH entries that are not its CLI; the others start the first one.
    const until = driver === ANTIGRAVITY ? isAntigravityCli : () => true;
    const searched = driver === ANTIGRAVITY ? withoutEmptyPathEntries(env, platform) : env;
    paths.push(binaryPath, ...(yield* commandCandidates(binaryPath, searched, until)));
  }
  return paths;
});

/**
 * Deletes superseded releases that are certain to be unused. The process list is slow, so it is read
 * once, before `withInstallLock` and the settings lock are taken. A process that starts, or a
 * settings file edited by hand, between a check and the delete is missed.
 */
export const makeDeleteUnusedReleases = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  const windows = (yield* HostProcess.Platform) === "win32";
  const foldCase = (value: string) => (windows ? value.toLowerCase() : value);
  // Another cleanup may have deleted a release since it was listed.
  const realPath = (file: string) =>
    fs.realPath(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(path.resolve(file)),
      ),
    );

  return Effect.fn("deleteUnusedReleases")(
    function* (
      superseded: ReadonlyArray<string>,
      withInstallLock: (
        use: (remove: (directory: string) => Effect.Effect<void>) => Effect.Effect<void>,
      ) => Effect.Effect<unknown>,
    ) {
      if (superseded.length === 0) return;
      const executables = yield* runningExecutables();
      // Without a process list, a release in use would look unused.
      if (Option.isNone(executables)) return;
      const deleteUnused = Effect.fnUntraced(function* (
        instances: ProviderInstanceConfigMap,
        remove: (directory: string) => Effect.Effect<void>,
      ) {
        const paths = yield* customBinaryPaths(instances);
        if (paths === null) return;
        const configured = yield* Effect.forEach(paths, realPath);
        const users = foldCase([...configured, executables.value].join("\n"));
        for (const directory of superseded) {
          const names = [directory, yield* realPath(directory)];
          const inUse = names.some((name) => users.includes(foldCase(name + path.sep)));
          if (!inUse) yield* remove(directory);
        }
      });
      yield* withInstallLock((remove) =>
        settings
          .withSettingsSnapshot((current) => deleteUnused(current.providerInstances, remove), {
            requireDecoded: true,
          })
          .pipe(Effect.provideContext(context), Effect.ignore),
      );
    },
    (cleanup) => cleanup.pipe(Effect.provideContext(context), Effect.ignore),
  );
});
