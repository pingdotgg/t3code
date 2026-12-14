import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as KeepAwake from "../background/KeepAwake.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* () {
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
  const dayAgo = (yield* Clock.currentTimeMillis) - 86_400_000;
  for (const { instanceId } of yield* registry.refresh()) {
    // Re-read: an update's result lands on every instance sharing its installation.
    const next = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    const state = next?.updateState;
    const compatibility = next?.compatibilityAdvisory?.latestVersionStatus;
    if (
      !next?.enabled ||
      next.versionAdvisory?.status !== "behind_latest" ||
      !next.versionAdvisory.canUpdate ||
      // An attempt that did not land is retried a day later, not on every sweep.
      ((state?.status === "failed" || state?.status === "unchanged") &&
        Date.parse(state.finishedAt ?? "") > dayAgo) ||
      compatibility === "broken" ||
      compatibility === "unsupported"
    )
      continue;
    if (!(yield* isEligible)) return;
    yield* runner.updateProvider({ provider: next.driver, instanceId }).pipe(Effect.ignore);
  }
});

export const layer = Layer.effectDiscard(
  Effect.sleep("30 minutes").pipe(
    Effect.andThen(sweep()),
    Effect.catchCause((cause) => Effect.logWarning("Provider auto-update failed", { cause })),
    Effect.forever,
    forkParked,
  ),
);
