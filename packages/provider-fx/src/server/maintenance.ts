import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  homebrewOwnershipFromCommandPath,
  isNixStoreCommandPath,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  resolveHomebrewProviderMaintenance,
  resolveMacPortsOwner,
  resolveMiseProviderMaintenance,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { FX_DRIVER_KIND } from "./constants.ts";

/** The stable release `fx upgrade` and fx's setup script install. */
const FX_LATEST_RELEASE_URL = "https://releases.fx.sh/latest.txt";

export const fetchLatestFxVersion = Effect.fn("fetchLatestFxVersion")(function* () {
  const client = yield* HttpClient.HttpClient;
  return yield* client.execute(HttpClientRequest.get(FX_LATEST_RELEASE_URL)).pipe(
    Effect.flatMap((response) =>
      response.status >= 200 && response.status < 300 ? response.text : Effect.succeed(""),
    ),
    Effect.map((body) => body.trim().match(/^v?(\d+\.\d+\.\d+)$/)?.[1] ?? null),
    Effect.timeout(4_000),
    Effect.orElseSucceed(() => null),
  );
});

// fx after 0.0.13 needs Darwin 24, but neither its installer nor its updater checks the host version.
const supportsLatestFx = Effect.fnUntraced(function* (platform: NodeJS.Platform) {
  return platform !== "darwin" || Number.parseInt(yield* HostProcess.KernelRelease, 10) >= 24;
});

/** Whether fx's own setup script leaves a CLI that runs here. fx has no Windows build. */
export const supportsFxInstall = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  return platform !== "win32" && (yield* supportsLatestFx(platform));
});

export const makeFxMaintenance = (
  lookupLatestVersion: Effect.Effect<string | null>,
): ProviderMaintenanceCapabilitiesResolver => ({
  resolve: Effect.fn("FxMaintenance.resolve")(function* (context) {
    const input = { provider: FX_DRIVER_KIND, packageName: null };
    const manualOnly = makeManualOnlyProviderMaintenanceCapabilities(input);
    if (context === null || !(yield* supportsLatestFx(context.platform))) {
      return manualOnly;
    }
    // fx has no mise registry tool, so a mise-owned install stays manual-only.
    if (yield* resolveMiseProviderMaintenance(input, undefined, context)) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        ...input,
        installPath: context.realCommandPath,
        lookupLatestVersion,
      });
    }
    if ([context.resolvedCommandPath, context.realCommandPath].some(isNixStoreCommandPath)) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        ...input,
        installPath: context.realCommandPath,
      });
    }
    const macPortsName = yield* resolveMacPortsOwner(context);
    if (macPortsName !== null) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        ...input,
        installPath: context.realCommandPath,
        ...(macPortsName ? { manualCommand: `sudo port upgrade ${macPortsName}` } : {}),
      });
    }
    const homebrew = homebrewOwnershipFromCommandPath(context.realCommandPath);
    if (homebrew) {
      if (homebrew.kind !== "formula" || homebrew.name !== "fx-agent") return manualOnly;
      return (yield* resolveHomebrewProviderMaintenance(input, homebrew, context)) ?? manualOnly;
    }
    return makeProviderMaintenanceCapabilities({
      ...input,
      updateExecutable: context.resolvedCommandPath,
      updateArgs: ["upgrade"],
      updateLockKey: `fx:${context.realCommandPath}`,
      platform: context.platform,
      env: context.env,
      lookupLatestVersion,
    });
  }),
});
