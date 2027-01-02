import { AcpRegistryOperationError, TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { makeAcpRegistrySessionPages } from "@t3tools/provider-acp/server/sessionPages";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { DshSettings } from "../settings.ts";
import {
  buildDshProcessEnvironment,
  DSH_DRIVER_KIND,
  type DshDiscoveredCatalog,
  extractDshCatalogFromConfigOptions,
  resolveDshHomePath,
  stripAmbientDshEnvironment,
} from "./acpSupport.ts";
import { makeDshAdapterV2 } from "./adapter.ts";
import { discoverDshSkills } from "./skills.ts";
import {
  buildInitialDshProviderSnapshot,
  checkDshProviderStatus,
  listDshSessions,
  probeDshModels,
} from "./status.ts";

const decodeDshSettings = Schema.decodeSync(DshSettings);

const DSH_MAINTENANCE = makePackageManagedProviderMaintenanceResolver({
  provider: DSH_DRIVER_KIND,
  npmPackageName: "@deepseek-ai/dsh",
  nativeUpdate: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "DeepSeek Harness does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

const unsupportedManagementOperation = (
  reason: "session_delete_unsupported" | "logout_unsupported" | "providers_unsupported",
  message: string,
) => Effect.fail(new AcpRegistryOperationError({ reason, message }));

export type DshDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost
  | ProviderLatestVersions.ProviderLatestVersions;

export const DshDriver: ProviderDriver<DshSettings, DshDriverEnv> = {
  driverKind: DSH_DRIVER_KIND,
  metadata: {
    displayName: "DeepSeek Harness",
    supportsMultipleInstances: true,
  },
  configSchema: DshSettings,
  defaultConfig: (): DshSettings => decodeDshSettings({}),
  create: Effect.fn("DshDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const userHomeDir = yield* HostProcess.HomeDirectory;
    const hostEnv = yield* HostProcess.Environment;

    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, userHomeDir),
    } satisfies DshSettings;

    const mergedEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      stripAmbientDshEnvironment(hostEnv),
    );
    const dshHome = resolveDshHomePath({
      instanceId,
      configuredHomePath: effectiveConfig.homePath,
      environmentHomePath: mergedEnv.DSH_HOME,
      stateDir: host.paths.stateDir,
      userHomeDir,
      path,
    });
    const processEnv = buildDshProcessEnvironment({
      settings: effectiveConfig,
      mergedEnvironment: mergedEnv,
      dshHome,
    });

    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DSH_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DSH_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });

    const discoveredCatalogRef = yield* Ref.make<DshDiscoveredCatalog | undefined>(undefined);
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(DSH_MAINTENANCE, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<DshSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialDshProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: Ref.get(discoveredCatalogRef).pipe(
        Effect.flatMap((catalog) =>
          checkDshProviderStatus({
            settings: effectiveConfig,
            environment: processEnv,
            dshHome,
            ...(catalog === undefined ? {} : { catalog }),
          }),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(currentSnapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap(publishSnapshot),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DSH_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the DeepSeek Harness provider snapshot.",
            cause,
          }),
      ),
    );

    const selfInvocation = yield* resolveSelfInvocation();
    const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();

    const orchestrationAdapter = yield* makeDshAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnv,
      selfInvocation,
      onSessionConfigurationUpdate: Effect.fn("DshDriver.onSessionConfigurationUpdate")(
        function* (configOptions) {
          const next = extractDshCatalogFromConfigOptions(configOptions);
          if (next.models.length === 0) return;
          const changed = yield* Ref.modify(discoveredCatalogRef, (previous) =>
            Equal.equals(previous, next) ? [false, previous] : [true, next],
          );
          if (changed) {
            yield* snapshot.refresh.pipe(Effect.ignore);
          }
        },
      ),
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: DSH_DRIVER_KIND,
          threadId,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DSH_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the DeepSeek Harness orchestration adapter.",
            cause,
          }),
      ),
    );

    const sessionPages = yield* makeAcpRegistrySessionPages;

    return {
      instanceId,
      driverKind: DSH_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverDshSkills({ cwd, dshHome, environment: processEnv }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      refreshModels: () =>
        !effectiveConfig.enabled
          ? Effect.void
          : probeDshModels({
              settings: effectiveConfig,
              environment: processEnv,
            }).pipe(
              Effect.flatMap((catalog) =>
                catalog.models.length > 0 ? Ref.set(discoveredCatalogRef, catalog) : Effect.void,
              ),
              Effect.andThen(snapshot.refresh),
              Effect.asVoid,
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DSH_DRIVER_KIND,
                    instanceId,
                    detail: "Failed to refresh DeepSeek Harness models.",
                    cause,
                  }),
              ),
            ),
      acpSessionManagement: {
        listSessions: (input) =>
          sessionPages
            .list(input, (cursor) =>
              listDshSessions({
                settings: effectiveConfig,
                environment: processEnv,
                cwd: input.cwd,
                ...(cursor === undefined ? {} : { cursor }),
              }),
            )
            .pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(SecureRandom.SecureRandom, random),
            ),
        deleteSession: () =>
          unsupportedManagementOperation(
            "session_delete_unsupported",
            "DeepSeek Harness does not advertise ACP session deletion.",
          ),
        logout: () =>
          unsupportedManagementOperation(
            "logout_unsupported",
            "DeepSeek Harness manages account sign-out inside its own app.",
          ),
        listProviders: () =>
          unsupportedManagementOperation(
            "providers_unsupported",
            "DeepSeek Harness configures model providers through its profile patches.",
          ),
        setProvider: () =>
          unsupportedManagementOperation(
            "providers_unsupported",
            "DeepSeek Harness configures model providers through its profile patches.",
          ),
        disableProvider: () =>
          unsupportedManagementOperation(
            "providers_unsupported",
            "DeepSeek Harness configures model providers through its profile patches.",
          ),
      },
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
