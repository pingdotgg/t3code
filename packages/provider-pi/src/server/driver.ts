import type { ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CodeySettings, PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import { codeyUsageReader, piUsageReader } from "./usage.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import { makePiAdapterV2, type PiAdapterV2DriverEnv } from "./adapter.ts";
import { codeyEnvironment, PI_FAMILY, type PiFamily } from "./family.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const UPDATE_PI = makePackageManagedProviderMaintenanceResolver({
  provider: PI_FAMILY.pi.driver,
  npmPackageName: "@earendil-works/pi-coding-agent",
  mise: { tool: "pi" },
  nativeUpdate: { args: ["update", "--self"] },
});

export type PiDriverEnv =
  | PiAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

function makePiFamilyDriver<Config extends CodeySettings>(
  family: PiFamily,
  schema: Schema.Codec<Config, unknown>,
  usage: ProviderUsageReader<Config, Path.Path | FileSystem.FileSystem>,
): ProviderDriver<Config, PiDriverEnv, Path.Path | FileSystem.FileSystem> {
  const { driver, label } = PI_FAMILY[family];
  return {
    driverKind: driver,
    metadata: {
      displayName: label,
      supportsMultipleInstances: true,
    },
    usage,
    configSchema: schema,
    defaultConfig: () => Schema.decodeSync(schema)({}),
    create: Effect.fn("PiFamilyDriver.create")(function* ({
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
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const host = yield* ProviderHost.ProviderHost;
      const hostEnv = yield* HostProcess.Environment;
      const home = yield* HostProcess.HomeDirectory;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const probeCwd = path.join(host.paths.providerStatusCacheDir, `${family}-status-probe`);
      // A server launched from Pi may carry its directory overrides. Only honor explicit instance overrides.
      const baseEnv = family === "pi" ? hostEnv : { ...hostEnv };
      if (family === "codey") {
        delete baseEnv.PI_CODING_AGENT_DIR;
        delete baseEnv.PI_CODING_AGENT_SESSION_DIR;
      }
      const mergedEnv = yield* mergeProviderInstanceEnvironment(environment, baseEnv);
      const processEnv = family === "codey" ? codeyEnvironment(config, mergedEnv, home) : mergedEnv;
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: driver,
        instanceId,
      });
      const stampIdentity = (snapshot: ServerProviderDraft): ServerProvider => ({
        ...snapshot,
        instanceId,
        driver,
        ...(displayName ? { displayName } : {}),
        ...(accentColor ? { accentColor } : {}),
        continuation: { groupKey: continuationIdentity.continuationKey },
      });
      const effectiveConfig = {
        ...config,
        enabled,
        ...(family === "codey" ? { binaryPath: expandHomePath(config.binaryPath, home) } : {}),
      };
      const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
        family === "codey"
          ? Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: driver,
                packageName: null,
              }),
            )
          : resolveProviderMaintenanceCapabilitiesEffect(UPDATE_PI, {
              binaryPath: effectiveConfig.binaryPath,
              env: processEnv,
              npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
      );

      const orchestrationAdapter = yield* makePiAdapterV2({
        instanceId,
        settings: effectiveConfig,
        environment: processEnv,
        family,
        continuationRequests,
      });
      const textGeneration = yield* makePiTextGeneration(
        effectiveConfig,
        processEnv,
        host.compatibility,
        family,
      );
      const checkProvider = fileSystem
        .makeDirectory(probeCwd, { recursive: true })
        .pipe(
          Effect.ignore,
          Effect.andThen(
            checkPiProviderStatus(
              effectiveConfig,
              processEnv,
              probeCwd,
              host.compatibility,
              family,
            ),
          ),
          Effect.map(stampIdentity),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodeySettings>>({
        resolveMaintenance,
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (settings) =>
          buildInitialPiProviderSnapshot(settings.provider, family).pipe(Effect.map(stampIdentity)),
        checkProvider,
        awaitEnrichmentOnRefresh: true,
        enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
          resolveMaintenance().pipe(
            Effect.flatMap((maintenanceCapabilities) =>
              enrichPiSnapshot({
                snapshot: currentSnapshot,
                maintenanceCapabilities,
                enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                publishSnapshot,
              }),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          ),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver,
              instanceId,
              detail: `Failed to build ${label} snapshot.`,
              cause,
            }),
        ),
      );

      return {
        instanceId,
        driverKind: driver,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        snapshotForCwd: (workspaceCwd) =>
          !effectiveConfig.enabled
            ? snapshot.getSnapshot
            : Effect.all([
                snapshot.getSnapshot,
                discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd, family).pipe(
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                  Effect.mapError(
                    (cause) =>
                      new ProviderDriverError({
                        driver,
                        instanceId,
                        detail: `Failed to discover ${label} workspace commands.`,
                        cause,
                      }),
                  ),
                ),
              ]).pipe(
                Effect.map(([machineSnapshot, commands]) => ({
                  ...machineSnapshot,
                  ...commands,
                  slashCommandsPending: false,
                })),
              ),
        orchestrationAdapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
  };
}

export const PiDriver = makePiFamilyDriver("pi", PiSettings, piUsageReader);
export const CodeyDriver = makePiFamilyDriver("codey", CodeySettings, codeyUsageReader);
