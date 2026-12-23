import type { ProviderInstanceConfigMap } from "@t3tools/contracts/providerInstance";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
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

const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));

/** Custom executables that provider instances name, as configured and as found on their PATH. */
export const customBinaryPaths = Effect.fn("customBinaryPaths")(function* (
  instances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
  const paths: Array<string> = [];
  for (const { config, environment } of Object.values(instances)) {
    const binaryPath = hasBinaryPath(config) ? expandHomePath(config.binaryPath.trim(), home) : "";
    if (!binaryPath) continue;
    const env = yield* mergeProviderInstanceEnvironment(environment);
    const resolved = yield* resolveCommandPath(binaryPath, { env });
    paths.push(binaryPath, ...(resolved === null ? [] : [resolved]));
  }
  return paths;
});

/**
 * Narrows superseded releases to those that are safe to delete. A custom path into a release
 * takes no lease, and neither does a process this server did not start.
 */
export const makeUnusedReleases = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  const path = yield* Path.Path;
  const windows = (yield* HostProcess.Platform) === "win32";
  const foldCase = (value: string) => (windows ? value.toLowerCase() : value);
  return Effect.fn("unusedReleases")(function* (directories: ReadonlyArray<string>) {
    if (directories.length === 0) return directories;
    const { providerInstances } = yield* settings.getSettings;
    const configured = yield* Effect.forEach(yield* customBinaryPaths(providerInstances), (file) =>
      fs.realPath(file).pipe(Effect.orElseSucceed(() => path.resolve(file))),
    );
    const releases = yield* Effect.forEach(directories, (directory) =>
      fs.realPath(directory).pipe(Effect.map((real) => ({ directory, real }))),
    );
    const unreferenced = (references: ReadonlyArray<string>) => (release: { real: string }) =>
      !references.some((file) => foldCase(file).includes(foldCase(release.real + path.sep)));
    const unconfigured = releases.filter(unreferenced(configured));
    if (unconfigured.length === 0) return [];
    const executables = yield* runningExecutables();
    // Without a process list, a release in use would look unused.
    if (Option.isNone(executables)) return [];
    return unconfigured
      .filter(unreferenced([executables.value]))
      .map((release) => release.directory);
  }, Effect.provideContext(context));
});
