import type { ServerProvider } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const SWEEP_INTERVAL = Duration.minutes(10);

// Pinned, custom-path and other manual-only installs report `canUpdate: false`.
const isAutoUpdateCandidate = (provider: ServerProvider): boolean =>
  provider.enabled &&
  provider.installed &&
  provider.versionAdvisory?.status === "behind_latest" &&
  provider.versionAdvisory.canUpdate &&
  provider.versionAdvisory.latestVersion !== null &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
  provider.updateState?.status !== "queued" &&
  provider.updateState?.status !== "running";

/**
 * Updates each eligible installation once per latest version, so a failure stays on its card until a
 * newer release appears or the server restarts. Stops as soon as a run starts or the setting turns off.
 */
export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (attempted: Set<string>) {
  const settings = yield* Settings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const sql = yield* SqlClient.SqlClient;
  const canStart = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    if (!current.autoUpdateProviders || !current.enableProviderUpdateChecks) return false;
    const rows = yield* sql<{ readonly active: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      ) AS active
    `.pipe(NodeSqliteClient.readOnly);
    return rows[0]?.active === 0;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not check provider update eligibility", { error }).pipe(
        Effect.as(false),
      ),
    ),
  );
  const visited = new Set<string>();
  while (yield* canStart) {
    // Re-read each time: an update also refreshes siblings that share its installation.
    const next = (yield* registry.getProviders).find(
      (provider) => isAutoUpdateCandidate(provider) && !visited.has(provider.instanceId),
    );
    if (next === undefined) return;
    visited.add(next.instanceId);
    const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
      next.instanceId,
      next.driver,
    );
    const installation = ProviderMaintenanceRunner.installationTargetKey(next.driver, capabilities);
    if (installation === null) continue;
    const key = `${installation}\0${next.versionAdvisory?.latestVersion}`;
    if (attempted.has(key)) continue;
    let deferred = false;
    yield* Effect.logInfo("auto-updating provider", {
      provider: next.driver,
      instanceId: next.instanceId,
      latestVersion: next.versionAdvisory?.latestVersion,
    });
    yield* runner
      .updateProvider({
        provider: next.driver,
        instanceId: next.instanceId,
        canStart: canStart.pipe(
          Effect.map((allowed) => {
            deferred = !allowed;
            return allowed;
          }),
        ),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("provider auto-update was refused", {
            provider: next.driver,
            instanceId: next.instanceId,
            reason: error.reason,
          }),
        ),
      );
    if (deferred) return;
    attempted.add(key);
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const changes = yield* settings.subscribeChanges;
    const attempted = new Set<string>();
    const run = sweep(attempted).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider auto-update sweep failed", { cause }),
      ),
    );
    const turnedOn = changes.pipe(
      Stream.map((value) => value.autoUpdateProviders),
      Stream.changes,
      Stream.filter((enabled) => enabled),
    );
    yield* forkParked(
      Stream.merge(Stream.tick(SWEEP_INTERVAL), turnedOn).pipe(Stream.runForEach(() => run)),
    );
  }),
);
