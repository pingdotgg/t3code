import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { OllamaSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../../config.ts";
import { createClaudeAdapter } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { type ClaudeAdapterDriverEnv } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import type { ClaudeModelCatalog } from "../ClaudeModelCatalog.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  buildOllamaClaudeEnvironment,
  checkOllamaProviderStatus,
  makePendingOllamaProvider,
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_LOCAL_DEFAULT_BASE_URL,
  ollamaHarnessClaudeSettings,
  resolveOllamaApiKey,
  resolveOllamaEndpoint,
} from "../OllamaProvider.ts";

const decodeOllamaSettings = Schema.decodeSync(OllamaSettings);

const OLLAMA_DRIVER_KIND = ProviderDriverKind.make("ollama");
const EMPTY_CLAUDE_CATALOG: ClaudeModelCatalog = { models: [] };

export type OllamaDriverEnv =
  | ClaudeAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ServerConfig.ServerConfig;

export const OllamaDriver: ProviderDriver<OllamaSettings, OllamaDriverEnv> = {
  driverKind: OLLAMA_DRIVER_KIND,
  metadata: {
    displayName: "Ollama",
    supportsMultipleInstances: true,
  },
  configSchema: OllamaSettings,
  defaultConfig: (): OllamaSettings => decodeOllamaSettings({}),
  create: Effect.fn("OllamaDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;

    // Keep all Claude CLI state for Ollama isolated from ~/.claude and per instance.
    const isolatedConfigDir = path.join(stateDir, "provider", "ollama", instanceId);
    if (enabled) {
      yield* fileSystem
        .makeDirectory(isolatedConfigDir, { recursive: true })
        .pipe(Effect.orElseSucceed(() => undefined));
    }

    const effectiveConfig: OllamaSettings = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    };
    const resolvedEndpoint = resolveOllamaEndpoint(effectiveConfig);
    const endpointBaseUrl = resolvedEndpoint.ok
      ? resolvedEndpoint.endpoint.baseUrl
      : effectiveConfig.mode === "cloud"
        ? OLLAMA_CLOUD_BASE_URL
        : OLLAMA_LOCAL_DEFAULT_BASE_URL;
    const apiKey = resolveOllamaApiKey(effectiveConfig);

    const processEnv = yield* buildOllamaClaudeEnvironment({
      configDir: isolatedConfigDir,
      endpointBaseUrl,
      mode: effectiveConfig.mode,
      apiKey,
      instanceEnvironment: environment,
      hostEnvironment,
    });

    const continuationGroupKey = `ollama:${endpointBaseUrl}:${isolatedConfigDir}`;
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: OLLAMA_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });

    const claudeHarnessConfig = ollamaHarnessClaudeSettings(effectiveConfig, isolatedConfigDir);
    const emptyCatalog = Effect.succeed(EMPTY_CLAUDE_CATALOG);

    const orchestrationAdapter = yield* createClaudeAdapter(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: claudeHarnessConfig,
      },
      {
        driver: OLLAMA_DRIVER_KIND,
        pinModelAliasesToSelectedModel: true,
        processEnvironment: processEnv,
        modelCatalog: emptyCatalog,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OLLAMA_DRIVER_KIND,
            instanceId,
            detail: "Failed to build Ollama orchestration adapter.",
            cause,
          }),
      ),
    );

    const textGeneration = yield* makeClaudeTextGeneration(
      claudeHarnessConfig,
      processEnv,
      emptyCatalog,
    );

    const checkProvider = checkOllamaProviderStatus(effectiveConfig, processEnv, stateDir).pipe(
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OllamaSettings>>({
      resolveMaintenance: () =>
        Effect.succeed({
          provider: OLLAMA_DRIVER_KIND,
          packageName: null,
          update: null,
          latestVersion: null,
        }),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingOllamaProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OLLAMA_DRIVER_KIND,
            instanceId,
            detail: `Failed to build Ollama snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: OLLAMA_DRIVER_KIND,
      continuationIdentity: {
        driverKind: OLLAMA_DRIVER_KIND,
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
