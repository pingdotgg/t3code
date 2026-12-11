import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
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

const PiGlobalSettings = Schema.fromJsonString(
  Schema.Struct({ selfUpdateCommand: Schema.optional(Schema.Array(Schema.String)) }),
);
const decodePiGlobalSettings = Schema.decodeUnknownOption(PiGlobalSettings);

// Pi runs PI_SELF_UPDATE_COMMAND or the global `selfUpdateCommand` setting for any install.
const hasConfiguredSelfUpdateCommand = Effect.fn("PiMaintenance.hasConfiguredSelfUpdateCommand")(
  function* (env: NodeJS.ProcessEnv) {
    if (env.PI_SELF_UPDATE_COMMAND?.trim()) return true;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = piHome(env, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
    const agentDir = env.PI_CODING_AGENT_DIR
      ? expandHomePath(env.PI_CODING_AGENT_DIR, home)
      : path.join(home, ".pi", "agent");
    const settings = yield* fileSystem
      .readFileString(path.join(agentDir, "settings.json"))
      .pipe(Effect.orElseSucceed(() => ""));
    const command = Option.getOrUndefined(decodePiGlobalSettings(settings))?.selfUpdateCommand;
    return (command?.length ?? 0) > 0;
  },
);

// Pi's standalone bun-binary release ships export-html/ beside the executable; npm installs keep it under dist/.
const isBunBinaryRelease = Effect.fn("PiMaintenance.isBunBinaryRelease")(function* (
  realCommandPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem
    .exists(path.join(path.dirname(realCommandPath), "export-html"))
    .pipe(Effect.orElseSucceed(() => false));
});

const resolvePiProviderMaintenance = Effect.fn("resolvePiProviderMaintenance")(function* (
  context: ProviderMaintenanceResolutionContext | null,
) {
  const capabilities = yield* packageManaged.resolve(context);
  if (
    !context ||
    capabilities.update?.lockKey !== `${DRIVER_KIND}-native` ||
    !(yield* isBunBinaryRelease(context.realCommandPath)) ||
    (yield* hasConfiguredSelfUpdateCommand(context.env))
  ) {
    return capabilities;
  }
  // `pi update --self` always refuses the bun-binary release.
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: DRIVER_KIND,
    packageName: NPM_PACKAGE_NAME,
    installPath: context.realCommandPath,
  });
});

export const PiMaintenanceResolver: ProviderMaintenanceCapabilitiesResolver = {
  resolve: resolvePiProviderMaintenance,
};
