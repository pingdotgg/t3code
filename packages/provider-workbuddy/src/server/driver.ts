import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { WorkBuddySettings } from "../settings.ts";
import { WorkBuddyAdapterV2Driver, type WorkBuddyAdapterV2DriverEnv } from "./adapter.ts";
import { resolveWorkBuddyHomeDir } from "./memory.ts";
import {
  WORKBUDDY_DRIVER_KIND,
  buildInitialWorkBuddyProviderSnapshot,
  checkWorkBuddyProviderStatus,
  discoverWorkBuddyCommandsForCwd,
  discoverWorkBuddySkills,
  enrichWorkBuddySnapshot,
} from "./status.ts";
import { makeWorkBuddyTextGeneration } from "./textGeneration.ts";
import { workBuddyUsageReader } from "./usage.ts";

const decodeWorkBuddySettings = Schema.decodeSync(WorkBuddySettings);

const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: WORKBUDDY_DRIVER_KIND,
  packageName: null,
});

export type WorkBuddyDriverEnv =
  | WorkBuddyAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

export const WorkBuddyDriver: ProviderDriver<
  WorkBuddySettings,
  WorkBuddyDriverEnv,
  FileSystem.FileSystem
> = {
  driverKind: WORKBUDDY_DRIVER_KIND,
  metadata: {
    displayName: "WorkBuddy",
    supportsMultipleInstances: true,
  },
  usage: workBuddyUsageReader,
  configSchema: WorkBuddySettings,
  defaultConfig: (): WorkBuddySettings => decodeWorkBuddySettings({}),
  create: Effect.fn("WorkBuddyDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const hostEnvironment = yield* HostProcess.Environment;
    const processEnv = yield* mergeProviderInstanceEnvironment(environment, hostEnvironment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: WORKBUDDY_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: WORKBUDDY_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies WorkBuddySettings;

    const orchestrationAdapter = yield* WorkBuddyAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config: effectiveConfig,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: WORKBUDDY_DRIVER_KIND,
            instanceId,
            detail: "Failed to build WorkBuddy orchestration adapter.",
            cause,
          }),
      ),
    );

    const textGeneration = yield* makeWorkBuddyTextGeneration({
      settings: effectiveConfig,
      environment: processEnv,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const checkProvider = checkWorkBuddyProviderStatus({
      settings: effectiveConfig,
      env: processEnv,
      cwd: host.paths.cwd,
      compatibility: host.compatibility,
    }).pipe(
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<WorkBuddySettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialWorkBuddyProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        enrichWorkBuddySnapshot({
          snapshot: currentSnapshot,
          maintenanceCapabilities: MAINTENANCE,
          enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
          publishSnapshot,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: WORKBUDDY_DRIVER_KIND,
            instanceId,
            detail: "Failed to build WorkBuddy snapshot.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: WORKBUDDY_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.gen(function* () {
              const configDir = yield* resolveWorkBuddyHomeDir(
                effectiveConfig.homePath,
                processEnv,
              );
              const [machineSnapshot, skills, slashCommands] = yield* Effect.all([
                snapshot.getSnapshot,
                discoverWorkBuddySkills(configDir, workspaceCwd),
                discoverWorkBuddyCommandsForCwd(configDir, workspaceCwd),
              ]);
              return {
                ...machineSnapshot,
                skills,
                slashCommands,
                slashCommandsPending: false,
              };
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: WORKBUDDY_DRIVER_KIND,
                    instanceId,
                    detail: "Failed to discover WorkBuddy workspace skills and commands.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
