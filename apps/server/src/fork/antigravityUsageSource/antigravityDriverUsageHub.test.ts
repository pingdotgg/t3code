import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { AntigravityDriver } from "../../provider/Drivers/AntigravityDriver.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";

const noManagedRuntime: ProviderInstallState = {
  driver: ProviderDriverKind.make("antigravity"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

const drainLocalUsageProbe = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* TestClock.adjust("31 seconds");
  yield* Effect.yieldNow;
});

const makeDriverHarness = Effect.fn("makeAntigravityDriverUsageHubHarness")(function* (options: {
  readonly hubUrlsEnv: string;
  readonly withOAuthToken?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-usage-hub-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);

  if (options.withOAuthToken) {
    const tokenPath = path.join(directories.profile, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(tokenPath, "fixture-token");
  }

  const executable: AntigravityInstallation.AntigravityExecutable = {
    executablePath: path.join(root, "agy"),
    source: "path",
    version: "1.5.23",
    managedVersionDirectory: null,
  };
  const installState = yield* SubscriptionRef.make(noManagedRuntime);
  let acquireCalls = 0;
  const spawns: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    state: SubscriptionRef.get(installState),
    changes: SubscriptionRef.changes(installState),
    start: Effect.succeed(noManagedRuntime),
    checkForUpdate: Effect.void,
    invalidateUpdateCheck: Effect.void,
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () => Effect.succeed(executable),
    acquire: () =>
      Effect.sync(() => {
        acquireCalls += 1;
        return executable;
      }),
  });

  const observedSpawner = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand") {
      spawns.push({ command: command.command, args: command.args.map(String) });
    }
    return spawner.spawn(command);
  });

  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Antigravity",
    enabled: true,
    config: AntigravityDriver.defaultConfig(),
    environment: [
      {
        name: "T3CODE_HUB_ANTIGRAVITY_USAGE_URLS",
        value: options.hubUrlsEnv,
        sensitive: false,
      },
    ],
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );

  return {
    instance,
    acquireCalls: () => acquireCalls,
    spawns,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-usage-hub-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);

const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver usage hub gating", (it) => {
  it.effect(
    "omits local usageLimits and skips probing when an allow-listed Antigravity usage hub is configured",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hubUrlsEnv: "http://snapshot.test:8317",
        });

        yield* harness.instance.snapshot.refresh;
        yield* drainLocalUsageProbe;
        yield* harness.instance.snapshot.refresh;

        expect((yield* harness.instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        expect(harness.acquireCalls()).toBe(0);
        expect(harness.spawns).toEqual([]);
      }),
  );

  it.effect(
    "skips spawning local agy usage even when a profile token exists if a usage hub is configured",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hubUrlsEnv: "http://snapshot.test:8317/management.html",
          withOAuthToken: true,
        });

        yield* harness.instance.snapshot.refresh;
        yield* drainLocalUsageProbe;
        yield* harness.instance.snapshot.refresh;

        expect((yield* harness.instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        expect(harness.acquireCalls()).toBe(0);
        expect(harness.spawns).toEqual([]);
      }),
  );

  it.effect.each([
    { name: "empty", hubUrlsEnv: "" },
    { name: "invalid", hubUrlsEnv: "not-a-url" },
  ])(
    "runs the upstream local usage probe when T3CODE_HUB_ANTIGRAVITY_USAGE_URLS is $name",
    ({ hubUrlsEnv }) =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({ hubUrlsEnv });
        const nextWithLimits = yield* Stream.toPull(
          harness.instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
          ),
        );

        yield* harness.instance.snapshot.refresh;
        const published = (yield* nextWithLimits)[0];

        expect(published?.usageLimits?.windows).toEqual([]);
        expect(published?.usageLimits?.unavailable?.reason).toBe("unsupported");
      }),
  );
});
