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

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (
  attempted: Map<string, string>,
) {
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
  if (!(yield* canStart)) return;
  for (const next of yield* registry.refresh()) {
    const { driver: provider, instanceId, versionAdvisory: version, updateState } = next;
    const compatibility = next.compatibilityAdvisory?.latestVersionStatus;
    if (
      !next.enabled ||
      !next.installed ||
      version?.status !== "behind_latest" ||
      !version.canUpdate ||
      !version.latestVersion ||
      compatibility === "broken" ||
      compatibility === "unsupported" ||
      updateState?.status === "queued" ||
      updateState?.status === "running"
    )
      continue;
    const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const installation = ProviderMaintenanceRunner.installationTargetKey(provider, capabilities);
    if (installation === null || attempted.get(installation) === version.latestVersion) continue;
    if (!(yield* canStart)) return;
    // Accounts sharing an installation also share its failure until another release appears.
    let deferred = false;
    yield* runner
      .updateProvider({
        provider,
        instanceId,
        canStart: canStart.pipe(
          Effect.map((allowed) => {
            deferred = !allowed;
            return allowed;
          }),
        ),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Provider auto-update refused", { instanceId, reason: error.reason }),
        ),
      );
    if (deferred) return;
    attempted.set(installation, version.latestVersion);
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const changes = yield* settings.subscribeChanges;
    const run = sweep(new Map()).pipe(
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
      Stream.merge(Stream.tick(Duration.minutes(10)), turnedOn).pipe(Stream.runForEach(() => run)),
    );
  }),
);
