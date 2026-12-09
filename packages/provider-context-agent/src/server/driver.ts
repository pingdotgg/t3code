/**
 * context-agent's server driver: the engine's `acp` bridge is spawned per
 * session, and the app's HTTP API answers the provider snapshot.
 *
 * @module provider-context-agent/server/driver
 */
import { ContextAgentSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { type ContextAgentAdapterV2DriverEnv, makeContextAgentAdapterV2Driver } from "./adapter.ts";
import { CONTEXT_AGENT_DRIVER_KIND, contextAgentCommand } from "./acpSupport.ts";
import { makeContextAgentAuth } from "./auth.ts";
import { followEngineModelChanges } from "./engineEvents.ts";
import {
  ENGINE_MCP_SERVER_NAME,
  engineMcpTokenFile,
  syncEngineMcpServer,
} from "./engineMcpServer.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialContextAgentSnapshot,
  checkContextAgentProviderStatus,
  type ContextAgentEngineCatalog,
  findContextAgentExecutable,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { makeContextAgentTextGeneration } from "./textGeneration.ts";
import { fetchEngineSkills } from "./skills.ts";

const decodeContextAgentSettings = Schema.decodeSync(ContextAgentSettings);

const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: CONTEXT_AGENT_DRIVER_KIND,
  packageName: null,
});

export type ContextAgentDriverEnv =
  | ContextAgentAdapterV2DriverEnv
  | HttpClient.HttpClient
  | ProviderHost.ProviderHost;

export const ContextAgentDriver: ProviderDriver<ContextAgentSettings, ContextAgentDriverEnv> = {
  driverKind: CONTEXT_AGENT_DRIVER_KIND,
  metadata: {
    displayName: "context-agent",
    supportsMultipleInstances: false,
  },
  configSchema: ContextAgentSettings,
  defaultConfig: (): ContextAgentSettings => decodeContextAgentSettings({}),
  create: Effect.fn("ContextAgentDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const httpClient = yield* HttpClient.HttpClient;
    const host = yield* ProviderHost.ProviderHost;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const instanceEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: CONTEXT_AGENT_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: CONTEXT_AGENT_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      command: expandHomePath(config.command, yield* HostProcess.HomeDirectory),
    } satisfies ContextAgentSettings;
    // Every session spawns the engine's bridge, so the status and each session start look for it.
    const findExecutable = findContextAgentExecutable(
      contextAgentCommand(effectiveConfig),
      instanceEnvironment,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    // The status probe learns which T3 slug runs on which engine selection.
    const engineCatalog = yield* Ref.make<ContextAgentEngineCatalog>(new Map());
    const resolveMaintenance = () => Effect.succeed(MAINTENANCE);
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<ContextAgentSettings>
    >({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialContextAgentSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkContextAgentProviderStatus(
        effectiveConfig,
        httpClient,
        engineCatalog,
        findExecutable,
      ).pipe(Effect.map(stampIdentity)),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CONTEXT_AGENT_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the context-agent provider snapshot.",
            cause,
          }),
      ),
    );

    // Claude and Codex threads get the engine's Goal, board and memory tools from this server.
    const engineMcpServer = host.mcpServer?.(ENGINE_MCP_SERVER_NAME);
    const engineMcpToken = yield* engineMcpTokenFile({
      environment: instanceEnvironment,
      home: yield* HostProcess.HomeDirectory,
    });
    const syncMcpServer =
      engineMcpServer === undefined
        ? Effect.void
        : syncEngineMcpServer({
            server: engineMcpServer,
            enabled,
            appUrl: effectiveConfig.appUrl,
            tokenFile: engineMcpToken,
          }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
    yield* (host.awaitServerReady ?? Effect.void).pipe(
      Effect.andThen(syncMcpServer),
      Effect.forkScoped,
    );

    // The app announces model and sign-in changes, so its models show here at once instead of at
    // the next periodic check. A stream also opens when the app starts, which is when it makes a
    // new MCP token if its file was removed.
    if (enabled) {
      yield* followEngineModelChanges(
        httpClient,
        effectiveConfig.appUrl,
        syncMcpServer.pipe(Effect.andThen(snapshot.refresh), Effect.asVoid),
      ).pipe(Effect.forkScoped);
    }

    const auth = yield* makeContextAgentAuth({
      instanceId,
      appUrl: effectiveConfig.appUrl,
      httpClient,
      onChanged: snapshot.refresh.pipe(Effect.asVoid),
    });

    const orchestrationAdapter = yield* makeContextAgentAdapterV2Driver({
      settings: effectiveConfig,
      httpClient,
      engineCatalog: () => Ref.get(engineCatalog),
      findExecutable,
    })
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: CONTEXT_AGENT_DRIVER_KIND,
              instanceId,
              detail: "Failed to build the context-agent orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: CONTEXT_AGENT_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      // The composer's `$` menu lists the skills the engine's runs read in the thread's folder.
      snapshotForCwd: (cwd) =>
        !enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              fetchEngineSkills(httpClient, effectiveConfig.appUrl, cwd).pipe(
                Effect.catchCause((cause) =>
                  Effect.as(
                    Effect.logWarning("The context-agent app did not list its skills.", {
                      cwd,
                      cause,
                    }),
                    [],
                  ),
                ),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      auth,
      orchestrationAdapter,
      textGeneration: makeContextAgentTextGeneration({
        settings: effectiveConfig,
        httpClient,
        engineCatalog: () => Ref.get(engineCatalog),
        resolveAttachmentPath: host.resolveAttachmentPath,
        fileSystem,
      }),
    } satisfies ProviderInstance;
  }),
};
