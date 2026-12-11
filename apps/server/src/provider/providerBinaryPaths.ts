import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerSettings from "../serverSettings.ts";
import * as Schema from "effect/Schema";

export const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const codex = ProviderDriverKind.make("codex");
const managedCodex = Schema.is(Schema.Struct({ setupMode: Schema.Literal("managed") }));

export const providerBinaryPaths = Effect.fn("providerBinaryPaths")(function* (
  entries: ProviderInstanceConfigMap,
) {
  const paths: string[] = [];
  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  for (const entry of Object.values(entries)) {
    const configured = hasBinaryPath(entry.config) ? entry.config.binaryPath.trim() : "";
    const existingCodex = entry.driver === codex && !managedCodex(entry.config);
    if (!configured && !existingCodex) continue;
    const binary = expandHomePath(configured || "codex", home);
    if (
      !binary.includes("/") &&
      !(windows && binary.includes("\\")) &&
      entry.environment?.some(
        ({ name, value }) =>
          (windows ? name.toUpperCase() : name) === "PATH" && typeof value !== "string",
      )
    ) {
      return yield* Effect.fail(
        "A custom provider command uses a secret PATH. Set its full executable path before removing a managed CLI.",
      );
    }
    paths.push(binary);
    const env = yield* mergeProviderInstanceEnvironment(entry.environment);
    const resolved = yield* resolveCommandPath(binary, {
      env: existingCodex ? yield* withVendorCliInstallPath(env) : env,
    });
    if (resolved && resolved !== binary) paths.push(resolved);
  }
  return paths;
});

// Custom executables bypass the managed runtime lease, even when they point into a managed release.
export const makeProtectedReleases = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("providerBinaryPaths.protectedReleases")(function* (directory: string) {
    const { providerInstances } = yield* settings.getSettings;
    // Registry hydration supplies a PATH-based Codex instance even before settings are saved.
    const paths = yield* providerBinaryPaths({
      [defaultInstanceIdForDriver(codex)]: { driver: codex },
      ...providerInstances,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const root = yield* fs.realPath(directory);
    const releases = new Set<string>();
    for (const binary of paths) {
      const real = yield* fs
        .realPath(binary)
        .pipe(Effect.orElseSucceed(() => path.resolve(binary)));
      for (const relative of [path.relative(directory, binary), path.relative(root, real)]) {
        const [release] = relative.split(path.sep);
        if (release) releases.add(release);
      }
    }
    return releases;
  });
});
