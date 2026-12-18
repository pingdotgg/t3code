#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import type { ProviderOwnership, ProviderPluginRelease } from "@t3tools/plugin-api/release";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  serveFixtureArtifacts,
  stageFixtureDistribution,
} from "../../../examples/provider-fixture/scripts/artifacts.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProviderPluginInstaller from "../src/plugins/ProviderPluginInstaller.ts";
import * as ProviderPluginSource from "../src/plugins/ProviderPluginSource.ts";
import * as ProviderDriverCatalog from "../src/provider/ProviderDriverCatalog.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import { BUILT_IN_DRIVERS } from "../src/provider/builtInDrivers.ts";
import { makeProviderInstanceRegistry } from "../src/provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsModule from "../src/serverSettings.ts";

class ProviderFederationCheckError extends Schema.TaggedError<ProviderFederationCheckError>()(
  "ProviderFederationCheckError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const assert = (check: () => void, detail: string) =>
  Effect.try({
    try: check,
    catch: (cause) => new ProviderFederationCheckError({ detail, cause }),
  });

const fixtureArtifacts = Effect.acquireRelease(
  Effect.tryPromise({
    try: () => serveFixtureArtifacts(),
    catch: (cause) =>
      new ProviderFederationCheckError({ detail: "Cannot serve the built fixture.", cause }),
  }),
  (server) => Effect.promise(server.close),
);

const instanceId = ProviderInstanceId.make("federation_fixture_work");
const driverKind = ProviderDriverKind.make("federationFixture");
const savedAccount: ProviderInstanceConfig = {
  driver: driverKind,
  displayName: "Fixture work",
  enabled: true,
  environment: [{ name: "FIXTURE_ACCOUNT", value: "work", sensitive: false }],
  config: {
    endpoint: "fixture://saved-endpoint",
    model: "saved-model",
    note: "Keep this account across plugin restarts.",
  },
};

const settingsLayer = (baseDir: string) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir))),
  );

const checkRestart = Effect.fn("checkProviderFederation.restart")(function* (input: {
  readonly release: ProviderPluginRelease;
  readonly enabled: boolean;
  readonly available: boolean;
  readonly save: boolean;
  readonly owners: ReadonlyArray<ProviderOwnership>;
}) {
  const catalog = yield* loadProviderPlugins(
    { format: 1, plugins: [{ enabled: input.enabled, release: input.release }] },
    undefined,
    input.owners,
  );
  yield* checkAccount(catalog, input);
  return catalog.owners;
});

const checkAccount = Effect.fn("checkProviderFederation.account")(function* (
  catalog: Effect.Success<typeof ProviderDriverCatalog.ProviderDriverCatalog>,
  input: { readonly save: boolean; readonly available: boolean },
) {
  const settings = yield* ServerSettingsModule.ServerSettingsService;
  if (input.save) {
    yield* settings.updateProviderInstance({
      operation: "create",
      instanceId,
      instance: savedAccount,
    });
  }
  // A fresh settings service reads the previous process's file. An unrelated write while the
  // plugin is disabled or missing must retain the unknown provider's complete account.
  const loadedSettings = yield* settings.getSettings;
  yield* assert(
    () => NodeAssert.deepStrictEqual(loadedSettings.providerInstances[instanceId], savedAccount),
    "Restart changed the saved provider account or its instance ID.",
  );
  yield* settings.updateSettings({ responseStreamingMode: "paragraph" });
  const afterWrite = yield* settings.getSettings;
  yield* assert(
    () => NodeAssert.deepStrictEqual(afterWrite.providerInstances[instanceId], savedAccount),
    "Saving settings discarded an unavailable provider's configuration.",
  );

  // The catalog erases each contribution's service requirements. After validating the fixture
  // identity, check that it has no usage reader before narrowing its creation context. The
  // implementation remains loaded only from the artifact, not linked into this checker.
  const drivers = yield* Effect.forEach(
    catalog.drivers.filter((driver) => driver.driverKind === driverKind),
    ({ usage, ...driver }) =>
      assert(
        () => NodeAssert.equal(usage, undefined),
        "The fixture unexpectedly contributed a usage reader.",
      ).pipe(
        Effect.as(
          driver as Omit<typeof import("@t3tools/provider-fixture/server").FixtureDriver, "usage">,
        ),
      ),
  );
  const { registry } = yield* makeProviderInstanceRegistry<ProviderHost.ProviderHost>({
    drivers,
    configMap: afterWrite.providerInstances,
  });
  const instance = yield* registry.getInstance(instanceId);
  const unavailable = yield* registry.listUnavailable;
  yield* assert(() => {
    NodeAssert.equal(catalog.providerPlugins?.[0]?.available, input.available);
    NodeAssert.equal(drivers.length, input.available ? 1 : 0);
    NodeAssert.equal(instance !== undefined, input.available);
    NodeAssert.equal(unavailable.length, input.available ? 0 : 1);
    if (!input.available) {
      NodeAssert.equal(unavailable[0]?.instanceId, instanceId);
      NodeAssert.equal(unavailable[0]?.driver, driverKind);
      NodeAssert.equal(unavailable[0]?.availability, "unavailable");
      NodeAssert.equal(unavailable[0]?.enabled, false);
    }
  }, "The registry did not preserve the selected provider's availability and identity.");
  if (instance !== undefined) {
    const snapshot = yield* instance.snapshot.getSnapshot;
    const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
    const host = yield* ProviderHost.ProviderHost;
    yield* assert(() => {
      NodeAssert.equal(snapshot.models[0]?.slug, "saved-model");
      NodeAssert.equal(snapshot.displayName, savedAccount.displayName);
      NodeAssert.equal(maintenance.latestVersionCacheKey, host.paths.baseDir);
    }, "The real remote did not consume the restored settings and the host's ProviderHost service.");
  }
});

const RestartState = Schema.Literals(["save", "available", "unavailable", "disabled"]);
type RestartState = typeof RestartState.Type;

const installedRestart = Effect.fn("checkProviderFederation.installedRestart")(function* (
  releaseId: string,
  state: RestartState,
  providerUrl: string | undefined,
) {
  const catalog = yield* ProviderDriverCatalog.ProviderDriverCatalog;
  const source = yield* ProviderPluginSource.ProviderPluginSource;
  const installation = source.installation;
  const available = state === "save" || state === "available";
  yield* assert(() => {
    NodeAssert.ok(installation);
    const selected = installation.selection.plugins[0];
    NodeAssert.ok(selected);
    NodeAssert.equal(selected.release.releaseId, releaseId);
    NodeAssert.equal(catalog.providerPlugins?.[0]?.releaseId, releaseId);
    const { node, web } = selected.release.artifacts;
    if (providerUrl === undefined) {
      NodeAssert.equal(installation.webFiles.has(web.entry), available);
    } else {
      NodeAssert.equal(selected.enabled, state !== "disabled");
      NodeAssert.equal(node.entry, new URL("./node/mf-manifest.json", providerUrl).href);
      NodeAssert.equal(web.entry, new URL("./web/mf-manifest.json", providerUrl).href);
      NodeAssert.equal(installation.nodeFiles.size, 0);
      NodeAssert.equal(installation.webFiles.size, 0);
    }
  }, "Browser and server need the same installed fixture.");
  yield* checkAccount(catalog, { save: state === "save", available });
});

const restartInstalled = Effect.fn("checkProviderFederation.launch")(function* (
  baseDir: string,
  releaseId: string,
  state: RestartState,
  providerUrl?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = [import.meta.filename, "--installed", baseDir, releaseId, state];
  if (providerUrl !== undefined) args.push(providerUrl);
  const code = yield* spawner.exitCode(
    ChildProcess.make(process.execPath, args, {
      env: { HOME: baseDir, T3CODE_HOME: baseDir },
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  yield* assert(() => NodeAssert.equal(code, 0), `Installed provider restart failed (${state}).`);
  yield* Console.log(`Installed provider ${releaseId} ${state}. Saved account retained.`);
});

const checkInstallation = Effect.fn("checkProviderFederation.installation")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-installed-provider-" });
  const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const stage = (id: "fixture-v1" | "fixture-v2") =>
    Effect.promise(() => stageFixtureDistribution(path.join(baseDir, id), id));
  const first = yield* stage("fixture-v1");
  const second = yield* stage("fixture-v2");
  yield* Effect.gen(function* () {
    const installer = yield* ProviderPluginInstaller.ProviderPluginInstaller;
    yield* installer.install(first.store, first.lockSha256);
    yield* restartInstalled(baseDir, "fixture-v1", "save");
    const rejected = yield* installer.install(second.store, first.lockSha256).pipe(Effect.result);
    const active = yield* installer.status();
    yield* assert(() => {
      NodeAssert.equal(rejected._tag, "Failure");
      NodeAssert.equal(active?.lockSha256, first.lockSha256);
    }, "An incorrect lock pin changed the active release.");
    yield* installer.install(second.store, second.lockSha256);
    yield* installer.install(second.store, second.lockSha256);
    yield* restartInstalled(baseDir, "fixture-v2", "available");
    yield* installer.rollback();
    yield* restartInstalled(baseDir, "fixture-v1", "available");
    yield* installer.disable();
    yield* installer.disable();
    yield* restartInstalled(baseDir, "fixture-v1", "unavailable");
    yield* installer.rollback();
    yield* restartInstalled(baseDir, "fixture-v1", "available");
    const manifest = path.join(
      stateDir,
      "plugin-artifacts",
      "installed",
      first.inventorySha256,
      "files",
      "web",
      "mf-manifest.json",
    );
    yield* fs.chmod(manifest, 0o600);
    yield* fs.writeFileString(manifest, "{}");
    yield* restartInstalled(baseDir, "fixture-v1", "unavailable");
    yield* installer.install(first.store, first.lockSha256);
    yield* restartInstalled(baseDir, "fixture-v1", "available");
    yield* fs.writeFileString(path.join(stateDir, "plugin-artifacts", "activation.json"), "{");
    const broken = yield* installer.status().pipe(Effect.result);
    yield* assert(
      () => NodeAssert.equal(broken._tag, "Failure"),
      "A corrupt activation must not silently load defaults.",
    );
    const recovered = yield* installer.install(second.store);
    yield* assert(
      () => NodeAssert.equal(recovered.lockSha256, second.lockSha256),
      "Installing without a pin must use the distribution's declared lock.",
    );
    yield* restartInstalled(baseDir, "fixture-v2", "available");
  }).pipe(Effect.provide(ProviderPluginInstaller.layer(stateDir)));
});

const checkRemoteInstallation = Effect.fn("checkProviderFederation.remoteInstallation")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-provider-" });
    const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    yield* Effect.gen(function* () {
      const installer = yield* ProviderPluginInstaller.ProviderPluginInstaller;
      const providerUrl = yield* Effect.gen(function* () {
        const { providerUrl } = yield* fixtureArtifacts;
        const added = yield* installer.add(providerUrl);
        const repeated = yield* installer.add(providerUrl);
        const previous = yield* installer.rollback().pipe(Effect.result);
        yield* assert(() => {
          NodeAssert.deepStrictEqual(repeated, added);
          NodeAssert.equal(previous._tag, "Failure");
        }, "Adding the same remote twice must preserve the selection and rollback history.");
        yield* restartInstalled(baseDir, "fixture-v1", "save", providerUrl);
        yield* installer.disable();
        yield* installer.disable();
        yield* restartInstalled(baseDir, "fixture-v1", "disabled", providerUrl);
        return providerUrl;
      }).pipe(Effect.scoped);
      const restored = yield* installer.rollback();
      const active = yield* installer.status();
      yield* assert(() => {
        NodeAssert.deepStrictEqual(active, restored);
        NodeAssert.deepStrictEqual(active?.remotes, [
          { source: providerUrl, pluginId: "t3/reference-provider" },
        ]);
        NodeAssert.equal(active?.lockSha256, undefined);
        NodeAssert.equal(active?.plugins[0]?.enabled, true);
      }, "Rollback and status must restore the enabled remote while its publisher is offline.");
      yield* restartInstalled(baseDir, "fixture-v1", "unavailable", providerUrl);
    }).pipe(Effect.provide(ProviderPluginInstaller.layer(stateDir)));
  },
);

export const checkProviderFederation = Effect.gen(function* () {
  yield* assert(
    () =>
      NodeAssert.equal(
        BUILT_IN_DRIVERS.some((driver) => driver.driverKind === driverKind),
        false,
      ),
    "The fixture must introduce a driver that is absent from the built-in catalog.",
  );
  const artifact = yield* fixtureArtifacts;
  const fileSystem = yield* FileSystem.FileSystem;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fixture-account-" });
  const release = fixtureRelease(artifact.entry, "/federation/fixture/mf-manifest.json");
  let owners: ReadonlyArray<ProviderOwnership> = [];
  const phases = [
    { name: "selected", enabled: true, available: true, save: true, release },
    { name: "disabled", enabled: false, available: false, save: false, release },
    {
      name: "missing",
      enabled: true,
      available: false,
      save: false,
      release: {
        ...release,
        artifacts: {
          ...release.artifacts,
          node: { ...release.artifacts.node, entry: new URL("missing.json", artifact.entry).href },
        },
      },
    },
    {
      name: "node-v2",
      enabled: true,
      available: true,
      save: false,
      release: {
        ...release,
        releaseId: "fixture-v2",
        artifacts: {
          ...release.artifacts,
          node: { ...release.artifacts.node, expose: "./provider-v2" },
        },
      },
    },
    { name: "restored", enabled: true, available: true, save: false, release },
  ];
  for (const phase of phases) {
    owners = yield* checkRestart({ ...phase, owners }).pipe(
      Effect.provide(Layer.fresh(settingsLayer(baseDir))),
      Effect.scoped,
    );
    yield* Console.log(`Independent provider: ${phase.name}; saved account retained.`);
  }
});

if (import.meta.main) {
  const [mode, home, release, state, providerUrl] = process.argv.slice(2);
  const check =
    mode === "--installed" && home && release && Schema.is(RestartState)(state)
      ? installedRestart(release, state, providerUrl).pipe(
          Effect.provide(
            ProviderDriverCatalog.layer.pipe(
              Layer.provideMerge(ProviderPluginSource.layer),
              Layer.provideMerge(settingsLayer(home)),
            ),
          ),
        )
      : checkProviderFederation.pipe(
          Effect.scoped,
          Effect.andThen(checkInstallation()),
          Effect.andThen(checkRemoteInstallation()),
        );
  check.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestProviderHost.layer({ runBackgroundWork: false }),
        SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
    NodeRuntime.runMain,
  );
}
