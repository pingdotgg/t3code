import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as KeepAwake from "../background/KeepAwake.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (
  attempted: Map<string, string>,
) {
  const settings = yield* Settings.ServerSettingsService;
  const isEligible = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    return (
      current.autoUpdateProviders &&
      current.enableProviderUpdateChecks &&
      !(yield* KeepAwake.hasActiveWork)
    );
  });
  if (!(yield* isEligible)) return;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  for (const { instanceId } of yield* registry.refresh()) {
    // Re-read: an update above also brings instances sharing its installation current.
    const next = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    const latest = next?.versionAdvisory?.latestVersion;
    const compatibility = next?.compatibilityAdvisory?.latestVersionStatus;
    if (
      !next?.enabled ||
      next.versionAdvisory?.status !== "behind_latest" ||
      !next.versionAdvisory.canUpdate ||
      !latest ||
      compatibility === "broken" ||
      compatibility === "unsupported"
    )
      continue;
    const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      next.driver,
    );
    const key = ProviderMaintenanceRunner.installationTargetKey(next.driver, capabilities);
    if (!key || attempted.get(key) === latest) continue;
    if (!(yield* isEligible)) return;
    attempted.set(key, latest);
    yield* runner.updateProvider({ provider: next.driver, instanceId }).pipe(Effect.ignore);
  }
});

export const layer = Layer.effectDiscard(
  Effect.suspend(() => {
    const attempted = new Map<string, string>();
    return Effect.sleep("30 minutes").pipe(
      Effect.andThen(sweep(attempted)),
      Effect.catchCause((cause) => Effect.logWarning("Provider auto-update failed", { cause })),
      Effect.forever,
    );
  }).pipe(forkParked),
);
