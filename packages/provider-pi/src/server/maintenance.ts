import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  npmGlobalPrefixFromCommandPath,
  readWrapperScript,
  runProbe,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolutionContext,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";

import { piHome } from "./usage.ts";

const DRIVER_KIND = ProviderDriverKind.make("pi");
const NPM_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

const packageManaged = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: NPM_PACKAGE_NAME,
  mise: { tool: "pi" },
  nativeUpdate: { args: ["update", "--self"] },
});

const decodePiGlobalSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      selfUpdateCommand: Schema.optional(Schema.Array(Schema.String)),
      npmCommand: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
);

const readPiGlobalSettings = Effect.fn("PiMaintenance.readPiGlobalSettings")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = piHome(context.env, yield* HostProcess.HomeDirectory, context.platform);
  const agentDir = context.env.PI_CODING_AGENT_DIR
    ? expandHomePath(context.env.PI_CODING_AGENT_DIR, home)
    : path.join(home, ".pi", "agent");
  const settings = yield* fileSystem
    .readFileString(path.join(agentDir, "settings.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  return Option.getOrUndefined(decodePiGlobalSettings(settings));
});

// Pi runs PI_SELF_UPDATE_COMMAND or the global `selfUpdateCommand` setting for any install.
const hasConfiguredSelfUpdateCommand = Effect.fn("PiMaintenance.hasConfiguredSelfUpdateCommand")(
  function* (context: ProviderMaintenanceResolutionContext) {
    if (context.env.PI_SELF_UPDATE_COMMAND?.trim()) return true;
    return ((yield* readPiGlobalSettings(context))?.selfUpdateCommand?.length ?? 0) > 0;
  },
);

/**
 * Pi's standalone bun-binary release ships export-html/ beside the executable (npm installs keep it
 * under dist/).
 */
const bunBinaryReleaseDir = Effect.fn("PiMaintenance.bunBinaryReleaseDir")(function* (
  binary: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.realPath(binary).pipe(
    Effect.map((real) => path.dirname(real)),
    Effect.flatMap((dir) =>
      fileSystem
        .exists(path.join(dir, "export-html"))
        .pipe(Effect.map((exists) => (exists ? dir : null))),
    ),
    Effect.orElseSucceed(() => null),
  );
});

/** Distro packages launch the release from a wrapper script that `exec`s its binary. */
function execTarget(script: string) {
  const match = /^[ \t]*exec[ \t]+(?:"(\/[^"\n]+)"|'(\/[^'\n]+)'|(\/\S+))/m.exec(script);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

const PACKAGE_SEGMENT = `/node_modules/${NPM_PACKAGE_NAME}/`;
// The whole command of a launcher that only starts Pi: an optional `exec`, an optional Node, one
// absolute path and the forwarded arguments. Anchored, with one run per part, so it is linear.
const FORWARDING_LAUNCH =
  /^(?:exec[ \t]+)?(?:(?:\S*\/)?node[ \t]+)?(?:"(\/[^"]+)"|'(\/[^']+)'|(\/[^\s"'$`\\;&|<>()]+))[ \t]+"\$@"$/;

/** The path a script starts when that is all it does, so Pi runs in the environment T3 Code sees. */
function forwardedLaunchTarget(script: string) {
  const commands = script
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const match = commands.length === 1 ? FORWARDING_LAUNCH.exec(commands[0]!) : null;
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

// Layouts where Pi runs yarn's or bun's updater, and pnpm's global store.
const OTHER_GLOBAL_LAYOUT =
  /\/\.?yarn\/|\/install\/global\/node_modules\/|\/global\/[^/]+\/\.pnpm\//;

function packageDir(target: string | undefined) {
  const index = target?.lastIndexOf(PACKAGE_SEGMENT) ?? -1;
  return target === undefined || index < 0
    ? []
    : [target.slice(0, index + PACKAGE_SEGMENT.length - 1)];
}

const hasGlobalLayout = (dirs: ReadonlyArray<string>) =>
  dirs.some(
    (dir) =>
      npmGlobalPrefixFromCommandPath(`${dir}/`, NPM_PACKAGE_NAME) !== null ||
      OTHER_GLOBAL_LAYOUT.test(dir),
  );

/**
 * Whether a launcher script only starts a Pi npm package that no global install owns, as a project
 * dependency is. `pi update --self` refuses those: Pi updates a package only below `npm root -g`
 * (`pnpm root -g` in pnpm's layout) or a `<prefix>/lib/node_modules`. Anything this cannot tell
 * apart keeps Pi's own updater.
 */
const launchesUnmanagedNpmInstall = Effect.fn("PiMaintenance.launchesUnmanagedNpmInstall")(
  function* (script: string, context: ProviderMaintenanceResolutionContext) {
    // Pi updates an install under PI_MANAGED_INSTALL_ROOT itself, whoever owns its npm package.
    if (
      context.platform === "win32" ||
      context.env.PI_PACKAGE_DIR ||
      context.env.PI_MANAGED_INSTALL_ROOT
    ) {
      return false;
    }
    const target = forwardedLaunchTarget(script);
    const namedDirs = packageDir(target);
    if (!target?.includes("/node_modules/") || hasGlobalLayout(namedDirs)) return false;

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realPath = (file: string) =>
      fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => undefined));
    // `node_modules/.bin/pi` names the package only once its link is followed.
    const realDirs = packageDir(yield* realPath(target));
    if (realDirs.length === 0 || hasGlobalLayout(realDirs)) return false;
    if (context.env.PI_SELF_UPDATE_COMMAND?.trim()) return false;
    const settings = yield* readPiGlobalSettings(context);
    if (settings?.selfUpdateCommand?.length) return false;

    const dirs = [...namedDirs, ...realDirs];
    const pnpm = dirs.some((dir) => /\/\.?pnpm\//.test(dir));
    const [command = "npm", ...commandArgs] = pnpm ? ["pnpm"] : (settings?.npmCommand ?? []);
    // Pi asks bun for its global folder when bun stands in for npm.
    if (command === "bun") return false;
    // Pi starts the package manager from the same environment, and refuses when it is missing.
    const installed = yield* resolveCommandPath(command, {
      env: { ...(yield* HostProcess.Environment), ...context.env },
    });
    const output = installed
      ? yield* runProbe(command, [...commandArgs, "root", "-g"], context.env)
      : "";
    // A probe that failed or timed out proves nothing.
    if (output === null) return false;
    const root = output.trim() ? path.resolve(output.trim()) : undefined;
    const roots = root === undefined ? [] : pnpm ? [root, path.dirname(root)] : [root];
    const candidates = [...roots, ...(yield* Effect.forEach(roots, realPath))];
    return !candidates.some(
      (candidate) =>
        candidate !== undefined &&
        dirs.some((dir) => dir.startsWith(candidate.endsWith("/") ? candidate : `${candidate}/`)),
    );
  },
);

const decodeReleaseManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ piConfig: Schema.optional(Schema.Struct({ name: Schema.String })) }),
  ),
);

/** Pi's `piConfig.name` rebrands a build; such a build has its own releases, not Pi's npm ones. */
const isRebrandedRelease = Effect.fn("PiMaintenance.isRebrandedRelease")(function* (
  releaseDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* fileSystem
    .readFileString(path.join(releaseDir, "package.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const name = Option.getOrUndefined(decodeReleaseManifest(manifest))?.piConfig?.name;
  return name !== undefined && name !== "pi";
});

const resolvePiProviderMaintenance = Effect.fn("resolvePiProviderMaintenance")(function* (
  context: ProviderMaintenanceResolutionContext | null,
) {
  const capabilities = yield* packageManaged.resolve(context);
  const update = capabilities.update;
  if (!context || update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  // The package-managed resolver may follow a shim, so check the executable it will run.
  const direct = yield* bunBinaryReleaseDir(update.executable);
  const wrapper = direct === null ? yield* readWrapperScript(update.executable) : "";
  const script = wrapper.startsWith("#!") ? wrapper : "";
  const target = execTarget(script);
  const releaseDir = direct ?? (target === undefined ? null : yield* bunBinaryReleaseDir(target));
  if (releaseDir === null) {
    return (yield* launchesUnmanagedNpmInstall(script, context))
      ? makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER_KIND,
          packageName: NPM_PACKAGE_NAME,
          installPath: context.realCommandPath,
        })
      : capabilities;
  }
  const packageName = (yield* isRebrandedRelease(releaseDir)) ? null : NPM_PACKAGE_NAME;
  if (yield* hasConfiguredSelfUpdateCommand(context)) return { ...capabilities, packageName };
  // `pi update --self` always refuses the bun-binary release.
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: DRIVER_KIND,
    packageName,
    installPath: context.realCommandPath,
  });
});

export const PiMaintenanceResolver: ProviderMaintenanceCapabilitiesResolver = {
  resolve: resolvePiProviderMaintenance,
};
