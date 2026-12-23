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
import { resolveCommandPath } from "@t3tools/shared/shell";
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

const CODEX = ProviderDriverKind.make("codex");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const usesManagedSetup = Schema.is(Schema.Struct({ setupMode: Schema.Literal("managed") }));

/**
 * Executables that provider instances start without a managed lease, as configured and as found on
 * their PATH. Null when a bare command depends on a secret PATH, which only the registry can read.
 */
export const customBinaryPaths = Effect.fn("customBinaryPaths")(function* (
  instances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const paths: Array<string> = [];
  // Codex has a default instance even when settings name none.
  const entries = { [defaultInstanceIdForDriver(CODEX)]: { driver: CODEX }, ...instances };
  for (const { driver, config, environment } of Object.values<ProviderInstanceConfig>(entries)) {
    const configured = hasBinaryPath(config) ? config.binaryPath.trim() : "";
    const command = driver === CODEX && !usesManagedSetup(config) ? "codex" : "";
    const binaryPath = expandHomePath(configured || command, home);
    if (!binaryPath) continue;
    const searchesPath = !binaryPath.includes("/") && !(windows && binaryPath.includes("\\"));
    const hasSecretPath = environment?.some(
      ({ name, value }) =>
        (windows ? name.toUpperCase() : name) === "PATH" && typeof value !== "string",
    );
    if (searchesPath && hasSecretPath) return null;
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment),
    );
    const resolved = yield* resolveCommandPath(binaryPath, { env });
    paths.push(binaryPath, ...(resolved === null ? [] : [resolved]));
  }
  return paths;
});

const SET_ASIDE_PREFIX = ".prune-";

interface SupersededReleases {
  readonly root: string;
  /** Inactive releases without a lease. */
  readonly superseded: Effect.Effect<ReadonlyArray<string>>;
  /** Keeps sessions and installs out; succeeds with nothing while an install runs. */
  readonly exclusively: <A, E>(
    use: (remove: (directory: string) => Effect.Effect<void>) => Effect.Effect<ReadonlyArray<A>, E>,
  ) => Effect.Effect<ReadonlyArray<A>>;
}

/**
 * Deletes superseded releases that are certain to be unused. A custom path takes no lease, and
 * neither does a process this server did not start. A release is renamed before the last check, so
 * nothing new can start from it, and goes back when that check finds a user or cannot tell.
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
  const setAside = (directory: string) =>
    path.join(path.dirname(directory), SET_ASIDE_PREFIX + path.basename(directory));
  const restore = (directory: string) =>
    fs.rename(setAside(directory), directory).pipe(Effect.ignore);

  const describe = Effect.fnUntraced(function* (directory: string) {
    const real = yield* fs.realPath(directory);
    const names = [directory, real, setAside(directory), setAside(real)];
    return { directory, prefixes: names.map((name) => foldCase(name + path.sep)) };
  });
  type Release = Effect.Success<ReturnType<typeof describe>>;
  const isNamedIn = (text: string, { prefixes }: Release) =>
    prefixes.some((prefix) => foldCase(text).includes(prefix));

  const withoutProcess = Effect.fnUntraced(function* (releases: ReadonlyArray<Release>) {
    if (releases.length === 0) return [];
    const executables = yield* runningExecutables().pipe(Effect.provideContext(context));
    // Without a process list, a release in use would look unused.
    if (Option.isNone(executables)) return [];
    return releases.filter((release) => !isNamedIn(executables.value, release));
  });
  // Saves nothing, but fails on a file that does not decode, where `getSettings` gives defaults.
  const requireDecodedSettings = settings.updateSettings({}, () => false);
  /** Holds off settings saves during `use`, which is skipped when the paths cannot be known. */
  const withCustomPaths = <A, E>(
    use: (paths: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<A>, E>,
  ) =>
    requireDecodedSettings.pipe(
      Effect.andThen(
        settings.withSettingsSnapshot(({ providerInstances }) =>
          customBinaryPaths(providerInstances).pipe(
            Effect.provideContext(context),
            Effect.flatMap((paths) => (paths === null ? Effect.succeed([]) : use(paths))),
          ),
        ),
      ),
    );

  return Effect.fn("deleteUnusedReleases")(function* ({
    root,
    superseded,
    exclusively,
  }: SupersededReleases) {
    const releases = yield* exclusively(() =>
      Effect.gen(function* () {
        // A server that was killed before the last check left these behind.
        for (const entry of yield* fs.readDirectory(root)) {
          if (!entry.startsWith(SET_ASIDE_PREFIX)) continue;
          yield* restore(path.join(root, entry.slice(SET_ASIDE_PREFIX.length)));
        }
        return yield* Effect.forEach(yield* superseded, describe);
      }),
    );
    const idle = yield* withoutProcess(releases);
    if (idle.length === 0) return;
    let checkedPaths = "";
    yield* Effect.acquireUseRelease(
      exclusively(() =>
        withCustomPaths((paths) =>
          Effect.gen(function* () {
            checkedPaths = paths.join("\n");
            const configured = yield* Effect.forEach(paths, (file) =>
              fs.realPath(file).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "NotFound",
                  () => Effect.succeed(path.resolve(file)),
                ),
              ),
            );
            const current = yield* superseded;
            return yield* Effect.filter(idle, (release) =>
              !current.includes(release.directory) ||
              configured.some((file) => isNamedIn(file, release))
                ? Effect.succeed(false)
                : fs.rename(release.directory, setAside(release.directory)).pipe(Effect.isSuccess),
            );
          }),
        ),
      ),
      (renamed) =>
        withoutProcess(renamed).pipe(
          Effect.flatMap((unused) =>
            exclusively((remove) =>
              withCustomPaths((paths) =>
                paths.join("\n") === checkedPaths
                  ? Effect.forEach(unused, ({ directory }) => remove(setAside(directory)))
                  : Effect.succeed([]),
              ),
            ),
          ),
        ),
      (renamed) => Effect.forEach(renamed, ({ directory }) => restore(directory)),
    );
  });
});
