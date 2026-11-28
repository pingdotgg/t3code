import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient } from "effect/http";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ClaudeAdapterV2 from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";

const layerDeps = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-claude-driver-" }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ResetCreditCoordinator.layerTest,
  ProviderInstallationGate.layer,
  ProviderLatestVersions.layer,
  Layer.mock(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner)({}),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    shouldRunScopeWork: () => Effect.succeed(false),
  }),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Fixture must not send HTTP")),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerTest = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    return ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: config,
      settings: {
        get: settings.getSettings,
        withSnapshot: settings.withSettingsSnapshot,
        changes: settings.streamChanges,
        subscribe: settings.subscribeChanges,
      },
      shouldRunBackgroundWork: () => Effect.succeed(false),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("Native Claude owns its credentials"),
    });
  }),
).pipe(Layer.provideMerge(layerDeps));

it.effect("uses the configured Claude home for shared skills", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-driver-" });
    const instance = yield* ClaudeDriver.create({
      instanceId: ProviderInstanceId.make("configured-home"),
      enabled: false,
      displayName: undefined,
      environment: [],
      config: { ...ClaudeDriver.defaultConfig(), homePath },
    });
    expect(instance.sharedSkillsDirectory).toBe(path.join(homePath, "skills"));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
