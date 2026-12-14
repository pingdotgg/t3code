import * as Clock from "effect/Clock";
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

/**
 * Per installation: its latest release, when this server first saw it as the latest, and whether
 * a failed install of it was retried.
 */
export type SeenReleases = Map<string, { version: string; seenAt: number; retried: boolean }>;

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (
  machineBusy: Effect.Effect<boolean>,
  seen: SeenReleases,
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
    const installation =
      ProviderMaintenanceRunner.installationTargetKey(
        next.driver,
        yield* registry.getProviderMaintenanceCapabilitiesForInstance(instanceId, next.driver),
      ) ?? instanceId;
    if (compatibility === "broken" || compatibility === "unsupported") {
      seen.delete(installation);
      continue;
    }
    // Whenever the latest release changes, or comes back, its day starts again.
    let release = seen.get(installation);
    if (release?.version !== latest) {
      release = { version: latest, seenAt: now, retried: false };
      seen.set(installation, release);
    }
    // Compatibility ranges are open-ended, so a release must stay the latest for a day before it
    // is installed: one that is pulled or marked broken in that time never is.
    if (now - release.seenAt < DAY_MS) continue;
    const state = next.updateState;
    // Only a failure since this release became the latest counts as its attempt.
    const retrying =
      (state?.status === "failed" || state?.status === "unchanged") &&
      Date.parse(state.finishedAt ?? "") >= release.seenAt;
    // One retry a day after a failure; after that, the next release.
    if (retrying && (release.retried || Date.parse(state?.finishedAt ?? "") > now - DAY_MS)) {
      continue;
    }
    if (!(yield* isEligible)) return;
    yield* runner
      .updateProvider({
        provider: next.driver,
        instanceId,
        // Only the release that waited out its day. An installer that names no version before
        // installing is trusted with the one checked here.
        canStart: (version) =>
          version === null || version.replace(/^v/, "") === latest.replace(/^v/, "")
            ? isEligible
            : Effect.succeed(false),
      })
      .pipe(Effect.ignore);
    // A dropped update puts back the state it replaced, so only a finished attempt is a new one.
    const after = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    if (retrying && after?.updateState?.finishedAt !== state?.finishedAt) release.retried = true;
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
    const seen: SeenReleases = new Map();
    // The first pass waits out startup's provider probes; later ones run every 30 minutes.
    yield* Effect.sleep("5 minutes").pipe(
      Effect.andThen(
        sweep(machineHasWork(), seen).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Provider auto-update failed", { cause })),
          Effect.andThen(Effect.sleep("30 minutes")),
          Effect.forever,
        ),
      ),
      forkParked,
    );
  }),
);
