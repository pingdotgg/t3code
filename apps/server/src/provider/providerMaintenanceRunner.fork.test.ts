import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";

import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const CODEX = ProviderDriverKind.make("codex");
const INSTANCE = ProviderInstanceId.make("codex");
const capabilities = makeProviderMaintenanceCapabilities({
  provider: CODEX,
  packageName: "@openai/codex",
  updateExecutable: "npm",
  updateArgs: ["install", "-g", "@openai/codex@latest"],
  updateLockKey: "npm-global",
});
const installed: ServerProvider = {
  instanceId: INSTANCE,
  driver: CODEX,
  enabled: true,
  installed: true,
  version: "0.1.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-13T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

// A driver whose update checks are off: each refresh builds its advisory as the drivers do.
const makeRegistry = Effect.gen(function* () {
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const httpClient = yield* HttpClient.HttpClient;
  const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([installed]);
  const refresh = enrichProviderSnapshotWithVersionAdvisory(installed, capabilities, {
    enableProviderUpdateChecks: false,
  }).pipe(
    Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.flatMap((snapshot) => Ref.setAndGet(providers, [snapshot])),
    Effect.orDie,
  );
  const registry: ProviderRegistry.ProviderRegistry["Service"] = {
    getProviders: Ref.get(providers),
    refresh: () => refresh,
    refreshInstance: () => refresh,
    reloadSecretsAndRefresh: () => refresh,
    rebuildMissingAndRefresh: refresh,
    applySecretAndRefresh: () => refresh,
    prepareUpdate: () => Effect.void,
    refreshAfterUpdate: () => refresh,
    refreshWorkspaceSnapshot: () => refresh,
    preloadAdapter: () => Effect.void,
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
    setProviderMaintenanceActionState: () => Ref.get(providers),
    streamChanges: Stream.empty,
  };
  return { registry, refresh };
});

const manifest: ModelManifest.ModelManifestData = {
  version: 1,
  currentModels: {},
  compatibility: [{ driver: CODEX, t3CodeRange: ">=0.0.42", ranges: [] }],
};
const readManifest = Effect.succeed(manifest);

describe("providerMaintenanceRunner (fork): a check the user asks for", () => {
  it.effect(
    "finds a newer version with update checks off, keeps it on later refreshes, and asks no one again",
    () => {
      let lookups = 0;
      return Effect.gen(function* () {
        const { registry, refresh } = yield* makeRegistry;
        const runner = yield* Layer.build(
          ProviderMaintenanceRunner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
                Layer.succeed(ModelManifest.ModelManifest, {
                  current: readManifest,
                  refresh: readManifest,
                  forceRefresh: readManifest,
                  refreshOnDemand: readManifest,
                  refreshInBackground: Effect.void,
                }),
                ProviderInstallationGate.layer,
                NodeFileSystem.layer,
              ),
            ),
          ),
        ).pipe(Effect.map(Context.get(ProviderMaintenanceRunner.ProviderMaintenanceRunner)));

        const before = yield* refresh;
        assert.strictEqual(before[0]?.versionAdvisory?.latestVersion, null);
        assert.strictEqual(lookups, 0);

        const checked = yield* runner.checkProviderUpdate({
          provider: CODEX,
          instanceId: INSTANCE,
        });
        assert.strictEqual(lookups, 1);
        assert.strictEqual(checked.providers[0]?.versionAdvisory?.status, "behind_latest");
        assert.strictEqual(checked.providers[0]?.versionAdvisory?.latestVersion, "0.2.0");
        assert.strictEqual(checked.providers[0]?.versionAdvisory?.canUpdate, true);

        // A background refresh keeps what the check found, without a lookup of its own.
        const later = yield* refresh;
        assert.strictEqual(later[0]?.versionAdvisory?.latestVersion, "0.2.0");
        assert.strictEqual(lookups, 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ProviderLatestVersions.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => {
                  lookups += 1;
                  return HttpClientResponse.fromWeb(request, Response.json({ version: "0.2.0" }));
                }),
              ),
            ),
            // Checking installs nothing.
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("A check must not run a command")),
            ),
          ),
        ),
      );
    },
  );
});
