import { makeTargetedProviderUpdateAction } from "@t3tools/provider-core/server/maintenanceResolver";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as KeepAwake from "../background/KeepAwake.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { machineHasWork, workLease } from "./providerMaintenanceCommandCoordinator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const DAY_MS = 86_400_000;

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (
  machineBusy: Effect.Effect<boolean>,
) {
  const settings = yield* Settings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const isEligible = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    return (
      current.autoUpdateProviders &&
      current.enableProviderUpdateChecks &&
      !(yield* KeepAwake.hasProviderWork) &&
      // Other T3 servers on this machine run the same CLIs and publish their work as a lease.
      !(yield* machineBusy)
    );
  }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orElseSucceed(() => false),
  );
  if (!(yield* isEligible)) return;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const now = yield* Clock.currentTimeMillis;
  const skippedInstallations = new Set<string>();
  for (const { instanceId } of yield* registry.refresh()) {
    // Re-read: an update's result lands on every instance sharing its installation.
    const next = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    const latest = next?.versionAdvisory?.latestVersion;
    const compatibility = next?.compatibilityAdvisory?.latestVersionStatus;
    if (
      !next?.enabled ||
      next.versionAdvisory?.status !== "behind_latest" ||
      !next.versionAdvisory.canUpdate ||
      !latest
    )
      continue;
    // Accounts sharing one CLI share its record; separate CLIs of one provider each have their own.
    const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      next.driver,
    );
    const installation =
      ProviderMaintenanceRunner.installationTargetKey(next.driver, capabilities) ?? instanceId;
    if (compatibility === "broken" || compatibility === "unsupported") {
      yield* sql`DELETE FROM provider_auto_update_releases WHERE installation = ${installation}`;
      continue;
    }
    if (skippedInstallations.has(installation)) continue;
    // A release waits a day, so one pulled or marked broken in that time is never installed. A newer
    // one does not restart the wait, or a CLI released daily would never update; a rollback, or an
    // installer that cannot install a given version, does. A failed install is retried a day later.
    // Stored, because a server that is closed every day never runs for a whole day.
    let [release] = yield* sql<{ version: string; installAt: number; attempts: number }>`
      SELECT version, install_at AS "installAt", attempts
      FROM provider_auto_update_releases WHERE installation = ${installation}`;
    const finishesWait =
      release?.attempts === 0 &&
      makeTargetedProviderUpdateAction(capabilities, release.version) !== null &&
      compareSemverVersions(release.version, latest) < 0 &&
      compareSemverVersions(release.version, next.versionAdvisory.currentVersion ?? latest) > 0;
    if (!release || (release.version !== latest && !finishesWait)) {
      release = { version: latest, installAt: now + DAY_MS, attempts: 0 };
      yield* sql`
        INSERT OR REPLACE INTO provider_auto_update_releases
          (installation, version, install_at, attempts)
        VALUES (${installation}, ${latest}, ${release.installAt}, 0)`;
    }
    if (now < release.installAt || release.attempts >= 2) continue;
    if (!(yield* isEligible)) return;
    const { version: waited } = release;
    const canInstall = Effect.gen(function* () {
      if (!(yield* isEligible)) return false;
      if (waited === latest) return true;
      // A newer version can be installed by hand or by another server while the update waits its
      // turn. A failed refresh returns the last snapshot, which cannot rule that out.
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const providers = yield* registry.refreshInstance(instanceId);
      const current = providers.find((p) => p.instanceId === instanceId);
      if (!current || current.checkedAt < startedAt) return false;
      const version =
        current.installedVersion !== undefined ? current.installedVersion : current.version;
      return version !== null && compareSemverVersions(version, waited) < 0;
    });
    const finishedAt = next.updateState?.finishedAt;
    yield* runner
      .updateProvider({
        provider: next.driver,
        instanceId,
        dropIfBusy: true,
        targetVersion: waited === latest ? undefined : waited,
        // Only the release that waited out its day. An installer that names no version before
        // installing is trusted with the one checked here.
        canStart: (version) =>
          version === null || version.replace(/^v/, "") === waited.replace(/^v/, "")
            ? canInstall
            : Effect.succeed(false),
      })
      .pipe(Effect.ignore);
    // A dropped update puts back the state it replaced, so only a finished attempt counts.
    const after = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    if (after?.updateState?.finishedAt !== finishedAt) {
      yield* sql`
        UPDATE provider_auto_update_releases
        SET attempts = attempts + 1, install_at = ${now + DAY_MS}
        WHERE installation = ${installation}`;
    } else {
      skippedInstallations.add(installation);
    }
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    // Every server publishes its work, whether or not its own automatic updates are on.
    yield* KeepAwake.holdWhileWanted(
      yield* KeepAwake.activeWork(KeepAwake.hasProviderWork),
      // A lost lease is taken again at once; a lock directory that cannot be used is retried slowly.
      Effect.scoped(Effect.flatMap(workLease(), ({ lost }) => lost)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not hold provider work lease", { cause }).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
          ),
        ),
        Effect.forever,
      ),
    ).pipe(forkParked);
    // The first pass waits out startup's provider probes; later ones run every 30 minutes.
    yield* Effect.sleep("5 minutes").pipe(
      Effect.andThen(
        sweep(machineHasWork()).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Provider auto-update failed", { cause })),
          Effect.andThen(Effect.sleep("30 minutes")),
          Effect.forever,
        ),
      ),
      forkParked,
    );
  }),
);
