import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderAutoUpdate from "./ProviderAutoUpdate.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const updated: string[] = [];

const provider = (
  name: string,
  overrides: Partial<ServerProvider> & { readonly canUpdate?: boolean } = {},
): ServerProvider => {
  const { canUpdate = true, ...rest } = overrides;
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make(name),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      updateCommand: null,
      canUpdate,
      checkedAt: "2026-12-01T00:00:00.000Z",
      message: null,
    },
    ...rest,
  };
};

const providers = Effect.succeed([
  provider("codex"),
  provider("pinned", { canUpdate: false }),
  provider("disabled", { enabled: false }),
  provider("broken", {
    compatibilityAdvisory: {
      status: "supported",
      latestVersionStatus: "broken",
      message: null,
      recommendedVersion: "1.0.0",
      recommendedRange: null,
    },
  }),
]);

const registry: ProviderRegistry.ProviderRegistry["Service"] = {
  getProviders: providers,
  refresh: () => providers,
  refreshInstance: () => providers,
  reloadSecretsAndRefresh: () => providers,
  rebuildMissingAndRefresh: providers,
  applySecretAndRefresh: () => providers,
  prepareUpdate: () => Effect.void,
  refreshAfterUpdate: () => providers,
  refreshWorkspaceSnapshot: () => providers,
  runtimeModeLimits: () => Effect.succeed([]),
  invalidateModelCaches: () => Effect.void,
  refreshModelCatalog: Effect.void,
  refreshUsageLimits: () => Effect.void,
  getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
  setProviderMaintenanceActionState: () => providers,
  streamChanges: Stream.empty,
};

it.effect("updates eligible providers once while no run is active", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* Settings.ServerSettingsService;
    const attempted = new Set<string>();
    const run = ProviderAutoUpdate.sweep(attempted);

    yield* run;
    assert.deepStrictEqual(updated, []);

    yield* settings.updateSettings({ autoUpdateProviders: true });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run-1', 'thread-1', 1, 'codex', 'running', '2026-12-01', '{}')
    `;
    yield* run;
    assert.deepStrictEqual(updated, []);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
    yield* run;
    yield* run;
    assert.deepStrictEqual(updated, ["codex"]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Settings.ServerSettingsService.layerTest(),
        Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
        Layer.succeed(
          ProviderMaintenanceRunner.ProviderMaintenanceRunner,
          ProviderMaintenanceRunner.ProviderMaintenanceRunner.of({
            updateProvider: (target) =>
              Effect.sync(() => {
                updated.push(typeof target === "string" ? target : target.provider);
                return { providers: [] } satisfies ServerProviderUpdatedPayload;
              }),
          }),
        ),
      ),
    ),
  ),
);
