import {
  type PluginInstallRecord,
  type PluginSource,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import { validateManifest } from "../host/manifest.ts";
import { readRegistry, updateRegistry } from "../host/registryFile.ts";
import {
  PLUGIN_LOCKFILE_NAME,
  pluginDataDir,
  pluginInstallDir,
  pluginLockfileSnapshotPath,
  pluginPackageDir,
  pluginsDataRootDir,
  pluginsRootDir,
} from "../paths.ts";
import { holdPluginStateLock } from "../stateLock.ts";

class PluginSourceError extends Schema.TaggedError<PluginSourceError>()("PluginSourceError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

class PluginManifestError extends Schema.TaggedError<PluginManifestError>()("PluginManifestError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

class PluginDependencyInstallError extends Schema.TaggedError<PluginDependencyInstallError>()(
  "PluginDependencyInstallError",
  { pluginId: Schema.String, exitCode: Schema.Int },
) {
  override get message() {
    return `Dependency installation for "${this.pluginId}" failed (pnpm install exited with code ${this.exitCode}).`;
  }
}

const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodePackageIdentity = Schema.decodeUnknownEffect(
  Schema.Struct({ name: TrimmedNonEmptyString, version: TrimmedNonEmptyString }),
);

export const resolveInstallHome = Effect.fn("PluginInstaller.resolveHome")(function* (
  baseDir?: string,
) {
  const home = yield* resolveBaseDir(baseDir);
  const devUrl = Option.getOrUndefined(yield* Config.option(Config.URL("VITE_DEV_SERVER_URL")));
  const { stateDir, serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(
    home.baseDir,
    devUrl,
    {
      baseDirIsExplicit: home.isExplicit,
    },
  );
  return { home, stateDir, serverRuntimeStatePath };
});

export const acquirePluginInstallLock = Effect.fn("PluginInstaller.acquireLock")(function* (
  baseDir: string,
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(baseDir, { recursive: true });
  yield* holdPluginStateLock(
    path.join(baseDir, `.${path.basename(stateDir)}-plugin-install.sqlite`),
    { operation: "install or removal", busyTimeoutMs: 250 },
  );
});

export const moveInstalledPackage = Effect.fn("PluginInstaller.moveInstalledPackage")(function* (
  packageDir: string,
  destination: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.rename(packageDir, destination).pipe(
    Effect.as(true),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.fail(error),
    }),
  );
});

export const listInstalledPlugins = Effect.fn("PluginInstaller.list")(function* (baseDir?: string) {
  const { stateDir } = yield* resolveInstallHome(baseDir);
  return (yield* readRegistry(stateDir)).plugins;
});

export const resolvePluginSource = Effect.fn("PluginInstaller.resolveSource")(function* (
  spec: string,
  link: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isFileSpec = spec.startsWith("file:");
  const location = isFileSpec ? spec.slice(5) : spec;
  const isUrl = !isFileSpec && /^[\w+.-]+:\/\//.test(spec);
  if (
    !isUrl &&
    Option.getOrUndefined(yield* fs.stat(location).pipe(Effect.option))?.type === "Directory"
  ) {
    return { kind: "local", path: location, link } satisfies PluginSource;
  }
  if (link) {
    return yield* new PluginSourceError({ reason: "--link requires a local plugin directory." });
  }
  if (/\.(?:tgz|tar\.gz)(?:[?#].*)?$/i.test(location)) {
    return {
      kind: "tarball",
      pathOrUrl: isUrl ? spec : path.resolve(location),
    } satisfies PluginSource;
  }
  if (
    /^(?:github:|git[+:@]|ssh:\/\/|https?:\/\/(?:www\.)?github\.com\/)/i.test(spec) ||
    /^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(spec)
  ) {
    return { kind: "github", repoSpec: spec } satisfies PluginSource;
  }
  if (isFileSpec || path.isAbsolute(spec) || /^\.\.?[/\\]/.test(spec)) {
    return { kind: "local", path: location, link } satisfies PluginSource;
  }
  return { kind: "npm", spec } satisfies PluginSource;
});

const decodePackedArchive = Schema.decodeEffect(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.Struct({ filename: TrimmedNonEmptyString }))),
);

const stagePackage = Effect.fn("PluginInstaller.stagePackage")(function* (
  source: Exclude<PluginSource, { kind: "local" }>,
  staging: string,
  candidate: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spec =
    source.kind === "npm"
      ? source.spec
      : source.kind === "tarball"
        ? source.pathOrUrl
        : source.repoSpec;
  const output = yield* spawner.string(
    ChildProcess.make("npm", ["pack", "--ignore-scripts", "--json", "--", spec], { cwd: staging }),
  );
  const [packed] = yield* decodePackedArchive(output);
  if (packed.filename !== path.basename(packed.filename)) {
    return yield* new PluginSourceError({ reason: "npm returned an invalid plugin archive name." });
  }
  yield* fs.makeDirectory(candidate);
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make("tar", ["-xf", packed.filename, "--strip-components=1", "-C", candidate], {
      cwd: staging,
    }),
  );
  if (exitCode !== 0) {
    return yield* new PluginSourceError({
      reason: `Could not extract the plugin archive (tar exited with code ${exitCode}).`,
    });
  }
});

export const installPlugin = Effect.fn("PluginInstaller.add")(function* (
  source: PluginSource,
  opts: { readonly hostVersion: string; readonly acceptRisk?: boolean },
  baseDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const localDir = source.kind === "local" ? yield* fs.realPath(source.path) : undefined;
  const { home, stateDir } = yield* resolveInstallHome(baseDir);
  yield* ServerConfig.initializeRefreshHome(home);

  // Stage on the same filesystem so publishing and restoring a package are renames.
  let keepStaging = false;
  const staging = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory: home.baseDir, prefix: ".plugin-stage-" }),
    (dir) => (keepStaging ? Effect.void : fs.remove(dir, { recursive: true }).pipe(Effect.orDie)),
  );
  const candidate = path.join(staging, "package");
  if (source.kind === "local") {
    if (source.link) {
      yield* fs.symlink(localDir!, candidate);
    } else {
      yield* fs.copy(localDir!, candidate);
    }
  } else {
    yield* stagePackage(source, staging, candidate);
  }
  const pkg = yield* fs
    .readFileString(path.join(candidate, "package.json"))
    .pipe(Effect.flatMap(decodePackageJson));
  const validation = validateManifest(pkg, opts.hostVersion, {
    acceptRisk: opts.acceptRisk === true,
  });
  if (!validation.ok) return yield* new PluginManifestError({ reason: validation.reason });

  const { id } = validation.manifest;
  const { name: packageName, version } = yield* decodePackageIdentity(pkg);
  const record: PluginInstallRecord = {
    id,
    packageName,
    title: validation.manifest.title,
    version,
    source: source.kind === "local" ? { ...source, path: localDir! } : source,
    status: "enabled",
    ...(opts.acceptRisk === true ? { acceptedRisk: true } : {}),
  };

  yield* acquirePluginInstallLock(home.baseDir, stateDir);

  const packageDir = pluginPackageDir(stateDir, id);
  const snapshotPath = pluginLockfileSnapshotPath(stateDir, id);
  const candidateLockfile = path.join(candidate, PLUGIN_LOCKFILE_NAME);
  const installedLockfile = path.join(packageDir, PLUGIN_LOCKFILE_NAME);
  const readLockfile = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
  const registry = yield* readRegistry(stateDir);
  const previous = registry.plugins.find((plugin) => plugin.id === id);
  const linked = source.kind === "local" && source.link;
  const previousCopied =
    previous !== undefined && !(previous.source.kind === "local" && previous.source.link);
  const savedLockfile = yield* readLockfile(snapshotPath);
  // Only a reinstall of the same version reuses the saved resolution; an upgrade keeps the lockfile it ships with.
  const reinstall = previousCopied && previous.version === version;
  const restoreLockfile = reinstall
    ? (savedLockfile ?? (yield* readLockfile(installedLockfile)))
    : undefined;
  const replaceLockfile = (file: string, contents: string) =>
    fs
      .writeFileString(path.join(staging, PLUGIN_LOCKFILE_NAME), contents)
      .pipe(Effect.andThen(fs.rename(path.join(staging, PLUGIN_LOCKFILE_NAME), file)));
  let nextLockfile: string | undefined;
  if (!linked) {
    if (restoreLockfile !== undefined) yield* replaceLockfile(candidateLockfile, restoreLockfile);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("pnpm", ["install", "--ignore-workspace"], { cwd: candidate }),
    );
    if (exitCode !== 0) return yield* new PluginDependencyInstallError({ pluginId: id, exitCode });
    nextLockfile = yield* readLockfile(candidateLockfile);
  }

  const undo: Array<ReturnType<typeof fs.remove>> = [];
  const createDirectory = Effect.fn("PluginInstaller.createDirectory")(function* (dir: string) {
    const created = yield* fs.makeDirectory(dir, { mode: 0o700 }).pipe(
      Effect.as(true),
      Effect.catchTags({
        PlatformError: Effect.fnUntraced(function* (error) {
          if (error.reason._tag !== "AlreadyExists" || (yield* fs.stat(dir)).type !== "Directory") {
            return yield* error;
          }
          return false;
        }),
      }),
    );
    if (created) undo.push(fs.remove(dir));
  });

  const backup = path.join(staging, "previous");
  yield* Effect.gen(function* () {
    yield* createDirectory(stateDir);
    yield* createDirectory(pluginsRootDir(stateDir));
    yield* createDirectory(pluginInstallDir(stateDir));
    yield* createDirectory(pluginsDataRootDir(stateDir));
    yield* createDirectory(pluginDataDir(stateDir, id));

    if (nextLockfile !== undefined && nextLockfile !== savedLockfile) {
      yield* replaceLockfile(snapshotPath, nextLockfile);
      undo.push(
        savedLockfile === undefined
          ? fs.remove(snapshotPath)
          : replaceLockfile(snapshotPath, savedLockfile),
      );
    }
    const replaced = yield* moveInstalledPackage(packageDir, backup);
    if (replaced) undo.push(fs.rename(backup, packageDir));
    yield* fs.rename(candidate, packageDir);
    undo.push(fs.remove(packageDir, { recursive: true }));

    yield* updateRegistry(stateDir, (plugins) => [
      ...plugins.filter((plugin) => plugin.id !== id),
      record,
    ]);
  }).pipe(
    Effect.onError(() =>
      Effect.forEach(undo.reverse(), (rollback) => rollback, { discard: true }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            keepStaging = true;
          }),
        ),
        Effect.orDie,
      ),
    ),
    Effect.uninterruptible,
  );
  return record;
}, Effect.scoped);
