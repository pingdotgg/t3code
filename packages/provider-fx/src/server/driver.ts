import { type ServerProviderUsageLimits, TextGenerationError } from "@t3tools/contracts";
import { FxSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { type FxAdapterV2DriverEnv, makeFxAdapterV2Driver } from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialFxProviderSnapshot,
  checkFxProviderStatus,
  readFxDefaultChoice,
} from "./status.ts";
import { readFxUsageLimits } from "./usageLimits.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { discoverFxSkills } from "./skills.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { fetchLatestFxVersion, makeFxMaintenance } from "./maintenance.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { FX_DRIVER_KIND } from "./acpSupport.ts";

const decodeFxSettings = Schema.decodeSync(FxSettings);

// See `supportsTextGeneration` in status.ts.
const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "fx does not provide application text generation.",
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

export type FxDriverEnv =
  | FxAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderHost.ProviderHost
  | ProviderLatestVersions.ProviderLatestVersions;

export const FxDriver: ProviderDriver<FxSettings, FxDriverEnv> = {
  driverKind: FX_DRIVER_KIND,
  metadata: {
    displayName: "fx",
    supportsMultipleInstances: true,
  },
  configSchema: FxSettings,
  defaultConfig: (): FxSettings => decodeFxSettings({}),
  create: Effect.fn("FxDriver.create")(function* ({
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
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: FX_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: FX_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies FxSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(
        makeFxMaintenance(
          fetchLatestFxVersion().pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
        ),
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
          npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
        },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    // Keep the last probed usage limits per instance so periodic `checkFxProviderStatus`
    // health checks preserve existing bars without blocking on `fx usage`, while clearing
    // immediately on sign-out or a Vercel team switch.
    const cachedUsageRef = yield* Ref.make<{
      readonly workspaceId: string | undefined;
      readonly usageLimits: ServerProviderUsageLimits | undefined;
    }>({ workspaceId: undefined, usageLimits: undefined });
    const checkProvider = checkFxProviderStatus(effectiveConfig, processEnv).pipe(
      Effect.flatMap((draft) =>
        Effect.gen(function* () {
          if (!draft.enabled || !draft.installed || draft.auth.status === "unauthenticated") {
            yield* Ref.set(cachedUsageRef, { workspaceId: undefined, usageLimits: undefined });
            return draft;
          }
          const cached = yield* Ref.get(cachedUsageRef);
          if (cached.workspaceId !== draft.auth.workspaceId) {
            yield* Ref.set(cachedUsageRef, {
              workspaceId: draft.auth.workspaceId,
              usageLimits: undefined,
            });
            return draft;
          }
          return cached.usageLimits === undefined
            ? draft
            : { ...draft, usageLimits: cached.usageLimits };
        }),
      ),
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const checkUsageLimits = readFxUsageLimits(effectiveConfig, processEnv).pipe(
      Effect.tap((result) =>
        Ref.update(cachedUsageRef, (previous) => {
          const nextWorkspaceId = result.auth?.workspaceId;
          const switched =
            previous.workspaceId !== undefined &&
            nextWorkspaceId !== undefined &&
            previous.workspaceId !== nextWorkspaceId;
          const retained =
            !switched &&
            result.usageLimits?.unavailable?.reason === "probeFailed" &&
            previous.usageLimits !== undefined &&
            previous.usageLimits.unavailable === undefined;
          return {
            workspaceId: nextWorkspaceId ?? (switched ? undefined : previous.workspaceId),
            usageLimits: retained ? previous.usageLimits : result.usageLimits,
          };
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<FxSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialFxProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      awaitEnrichmentOnRefresh: true,
      checkUsageLimits,
      recoverUsageOnInterval: true,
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
            driver: FX_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the fx provider snapshot.",
            cause,
          }),
      ),
    );

    // Subscribe immediately so no post-startup or team-switch snapshot is missed, and fork
    // `refreshUsage` so the stream stays responsive while a slow `fx usage` probe runs.
    // Waiting on `checkProvider` (which itself waits on `host.awaitServerReady`) ensures no
    // usage CLI processes spawn before server readiness.
    const triggerUsageRefreshIfMissing = snapshot.getSnapshot.pipe(
      Effect.flatMap((current) =>
        current.enabled &&
        current.installed &&
        current.auth.status === "authenticated" &&
        current.usageLimits === undefined
          ? (snapshot.refreshUsage ?? Effect.void)
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
    );
    yield* snapshot.streamChanges.pipe(
      Stream.runForEach((next) =>
        next.enabled &&
        next.installed &&
        next.auth.status === "authenticated" &&
        next.usageLimits === undefined
          ? Effect.forkScoped(triggerUsageRefreshIfMissing).pipe(Effect.asVoid)
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );

    const orchestrationAdapter = yield* makeFxAdapterV2Driver((cwd) =>
      readFxDefaultChoice(effectiveConfig, processEnv, cwd).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    )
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
              driver: FX_DRIVER_KIND,
              instanceId,
              detail: "Failed to build the fx orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: FX_DRIVER_KIND,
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
              discoverFxSkills({ cwd, environment: processEnv }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
