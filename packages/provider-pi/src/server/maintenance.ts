import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  readWrapperScript,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolutionContext,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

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
    Schema.Struct({ selfUpdateCommand: Schema.optional(Schema.Array(Schema.String)) }),
  ),
);

// Pi runs PI_SELF_UPDATE_COMMAND or the global `selfUpdateCommand` setting for any install.
const hasConfiguredSelfUpdateCommand = Effect.fn("PiMaintenance.hasConfiguredSelfUpdateCommand")(
  function* (context: ProviderMaintenanceResolutionContext) {
    if (context.env.PI_SELF_UPDATE_COMMAND?.trim()) return true;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = piHome(context.env, yield* HostProcess.HomeDirectory, context.platform);
    const agentDir = context.env.PI_CODING_AGENT_DIR
      ? expandHomePath(context.env.PI_CODING_AGENT_DIR, home)
      : path.join(home, ".pi", "agent");
    const settings = yield* fileSystem
      .readFileString(path.join(agentDir, "settings.json"))
      .pipe(Effect.orElseSucceed(() => ""));
    const command = Option.getOrUndefined(decodePiGlobalSettings(settings))?.selfUpdateCommand;
    return (command?.length ?? 0) > 0;
  },
);

/**
 * Whether a wrapper script does nothing but `exec` a Pi in a project's node_modules, which
 * `pi update --self` refuses. Any other command could configure Pi's updater or pick another Pi.
 * Pi does update global installs behind a wrapper: npm keeps them in `lib/node_modules`, and pnpm,
 * bun and Yarn under a `global` folder. A folder the script computes could be either.
 */
const launchesProjectInstall = (script: string) => {
  const launch =
    /^#!.*\n(?:[ \t]*(?:#.*)?\n)*[ \t]*exec[ \t]+(?:(?:\/\S*\/)?(?:node|bun)[ \t]+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"']+))/.exec(
      script,
    );
  const target = launch?.[1] ?? launch?.[2] ?? launch?.[3] ?? "";
  const [, root = "", folder = ""] =
    /^(.*\/([^/$`]+))\/node_modules\/(?:@earendil-works\/pi-coding-agent\/|\.bin\/pi$)/.exec(
      target,
    ) ?? [];
  return (
    folder !== "" && !/^(?:lib|\.{1,2})$/.test(folder) && !/\/(?:global|pnpm)(?:\/|$)/i.test(root)
  );
};

/**
 * Pi's standalone bun-binary release ships export-html/ beside the executable (npm installs keep it
 * under dist/). Distro packages launch it from a wrapper script that `exec`s the release binary.
 */
const inspectNativeInstall = Effect.fn("PiMaintenance.inspectNativeInstall")(function* (
  commandPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const releaseDir = (binary: string) =>
    fileSystem.realPath(binary).pipe(
      Effect.map((real) => path.dirname(real)),
      Effect.flatMap((dir) =>
        fileSystem
          .exists(path.join(dir, "export-html"))
          .pipe(Effect.map((exists) => (exists ? dir : null))),
      ),
      Effect.orElseSucceed(() => null),
    );
  const direct = yield* releaseDir(commandPath);
  if (direct !== null) return { releaseDir: direct };
  const script = yield* readWrapperScript(commandPath);
  if (!script.startsWith("#!")) return null;
  const match = /^[ \t]*exec[ \t]+(?:"(\/[^"\n]+)"|'(\/[^'\n]+)'|(\/\S+))/m.exec(script);
  const target = match?.[1] ?? match?.[2] ?? match?.[3];
  const dir = target === undefined ? null : yield* releaseDir(target);
  if (dir !== null) return { releaseDir: dir };
  return launchesProjectInstall(script) ? { releaseDir: null } : null;
});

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
  const install = yield* inspectNativeInstall(update.executable);
  if (!install) return capabilities;
  const packageName =
    install.releaseDir !== null && (yield* isRebrandedRelease(install.releaseDir))
      ? null
      : NPM_PACKAGE_NAME;
  if (yield* hasConfiguredSelfUpdateCommand(context)) return { ...capabilities, packageName };
  // `pi update --self` always refuses the bun-binary release and project installs.
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: DRIVER_KIND,
    packageName,
    installPath: context.realCommandPath,
  });
});

export const PiMaintenanceResolver: ProviderMaintenanceCapabilitiesResolver = {
  resolve: resolvePiProviderMaintenance,
};
