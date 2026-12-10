import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { holdServerOwnershipLock } from "../../serverOwnership.ts";
import { requestUninstall } from "../enablement/commands.ts";
import { isPluginId } from "../host/manifest.ts";
import { readRegistry, updateRegistry } from "../host/registryFile.ts";
import { pluginDataDir, pluginLockfileSnapshotPath, pluginPackageDir } from "../paths.ts";
import { acquirePluginInstallLock, moveInstalledPackage, resolveInstallHome } from "./installer.ts";

export class InvalidPluginIdError extends Schema.TaggedError<
  InvalidPluginIdError,
  { readonly brand: unique symbol }
>()("InvalidPluginIdError", {}) {
  override get message() {
    return "Invalid plugin identifier.";
  }
}

export class PluginNotInstalledError extends Schema.TaggedError<
  PluginNotInstalledError,
  { readonly brand: unique symbol }
>()("PluginNotInstalledError", { pluginId: Schema.String }) {
  override get message() {
    return `Plugin "${this.pluginId}" is not installed.`;
  }
}

export const removePluginPackage = Effect.fn("PluginInstaller.removePackage")(function* <E = never>(
  pluginId: string,
  { baseDir, stateDir }: { readonly baseDir: string; readonly stateDir: string },
  disable?: () => Effect.Effect<void, E, FileSystem.FileSystem | Path.Path>,
) {
  if (!isPluginId(pluginId)) return yield* new InvalidPluginIdError();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(baseDir))) return yield* new PluginNotInstalledError({ pluginId });
  yield* acquirePluginInstallLock(baseDir, stateDir);

  const { plugins } = yield* readRegistry(stateDir);
  const record = plugins.find((plugin) => plugin.id === pluginId);
  if (record === undefined) return yield* new PluginNotInstalledError({ pluginId });
  if (record.status === "enabled" && disable !== undefined) yield* disable();

  // Retain the staged package if a failed registry write also prevents its restoration.
  let keepStaging = false;
  const staging = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory: baseDir, prefix: ".plugin-remove-" }),
    (dir) => (keepStaging ? Effect.void : fs.remove(dir, { recursive: true }).pipe(Effect.orDie)),
  );
  const packageDir = pluginPackageDir(stateDir, pluginId);
  const backup = path.join(staging, "package");
  yield* Effect.gen(function* () {
    const moved = yield* moveInstalledPackage(packageDir, backup);
    yield* updateRegistry(stateDir, (plugins) =>
      plugins.filter((plugin) => plugin.id !== pluginId),
    ).pipe(
      Effect.onError(() =>
        moved
          ? fs.rename(backup, packageDir).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  keepStaging = true;
                }),
              ),
              Effect.orDie,
            )
          : Effect.void,
      ),
    );
  }).pipe(Effect.uninterruptible);
  yield* fs.remove(pluginLockfileSnapshotPath(stateDir, pluginId), { force: true });

  return { removed: true, dataDirPreserved: pluginDataDir(stateDir, pluginId) } as const;
}, Effect.scoped);

export const removeInstalledPlugin = Effect.fn("PluginInstaller.remove")(function* (
  pluginId: string,
  cliBaseDir?: string,
) {
  if (!isPluginId(pluginId)) return yield* new InvalidPluginIdError();
  const {
    home: { baseDir },
    stateDir,
    serverRuntimeStatePath,
  } = yield* resolveInstallHome(cliBaseDir);
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(baseDir))) return yield* new PluginNotInstalledError({ pluginId });

  const ownership = yield* holdServerOwnershipLock(serverRuntimeStatePath).pipe(Effect.result);
  if (ownership._tag === "Success")
    return yield* removePluginPackage(pluginId, { baseDir, stateDir });
  if (ownership.failure._tag !== "ServerAlreadyRunningError") return yield* ownership.failure;
  return yield* requestUninstall(stateDir, pluginId);
}, Effect.scoped);
