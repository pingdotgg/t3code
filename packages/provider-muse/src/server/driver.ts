import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeMuseEnvironment, MuseProviderCapabilities } from "./capabilities.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkMuseProviderStatus, makePendingMuseProvider, readMuseUsage } from "./status.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import { makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { enrichMuseSnapshot, latestMuseVersion, museMaintenance } from "./maintenance.ts";
import { museUsageReader } from "./usage.ts";
import type * as MuseUsageHome from "./MuseUsageHome.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";

const DRIVER_KIND = ProviderDriverKind.make("muse");
const decodeMuseSettings = Schema.decodeSync(MuseSettings);
const USAGE_RETRY_MS = 5 * 60_000;

export type MuseDriverEnv =
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const MuseDriver: ProviderDriver<
  MuseSettings,
  MuseDriverEnv,
  Path.Path | MuseUsageHome.MuseUsageHome
> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Muse Code", supportsMultipleInstances: true },
  usage: museUsageReader,
  configSchema: MuseSettings,
  defaultConfig: () => decodeMuseSettings({}),
  create: Effect.fn("MuseDriver.create")(function* ({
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
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const { cwd } = host.paths;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const hostEnvironment = yield* HostProcess.Environment;
    // Drop an inherited META_API_KEY so Muse uses its login; an instance value still wins.
    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      makeMuseEnvironment(hostEnvironment),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies MuseSettings;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // Turns and `muse usage` both report the account allowance; the newest report wins.
    const latestUsage = yield* Ref.make<ProviderUsageLimitsReport | undefined>(undefined);
    const usagePermit = yield* Semaphore.make(1);
    const withLatestUsage = (provider: ServerProvider) =>
      Ref.get(latestUsage).pipe(
        Effect.map((report): ServerProvider =>
          report
            ? {
                ...provider,
                ...(report.authLabel
                  ? { auth: { ...provider.auth, label: report.authLabel } }
                  : {}),
                usageLimits: makeUsageLimits({
                  checkedAt: report.checkedAt,
                  windows: report.windows,
                }),
              }
            : provider,
        ),
      );
    const storeUsage = (report: ProviderUsageLimitsReport) =>
      Ref.modify(latestUsage, (previous) =>
        previous && Date.parse(report.checkedAt) < Date.parse(previous.checkedAt)
          ? [false, previous]
          : [true, report],
      );
    const checkUsageLimits = Effect.gen(function* () {
      // An API key is billed per token and has no subscription windows.
      if (processEnvironment.META_API_KEY) return undefined;
      const report = yield* readMuseUsage(effectiveConfig, processEnvironment, cwd);
      return report && (yield* storeUsage(report))
        ? makeUsageLimits({ checkedAt: report.checkedAt, windows: report.windows })
        : undefined;
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(museMaintenance, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnvironment,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const resolveMaintenance = Effect.fn("MuseDriver.resolveMaintenance")(function* (options?: {
      readonly fresh?: boolean;
    }) {
      const capabilities = yield* resolveInstallation(options);
      // The maintenance runner requests fresh capabilities around an explicit update
      // and needs the native target version to verify that the command actually upgraded.
      const latestVersion =
        options?.fresh && !capabilities.lookupLatestVersion
          ? yield* latestMuseVersion(processEnvironment, { fresh: true }).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            )
          : undefined;
      return latestVersion !== undefined ? { ...capabilities, latestVersion } : capabilities;
    });
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MuseSettings>>({
      // Status refresh respects update checks; explicit updates use the resolver below.
      resolveMaintenance: (options) =>
        host.settings.get.pipe(
          Effect.orDie,
          Effect.flatMap((settings) =>
            settings.enableProviderUpdateChecks
              ? resolveMaintenance(options)
              : resolveInstallation(options),
          ),
        ),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingMuseProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkMuseProviderStatus(effectiveConfig, processEnvironment, cwd).pipe(
        Effect.map(stampIdentity),
        Effect.flatMap(withLatestUsage),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichMuseSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              environment: processEnvironment,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap(publishSnapshot),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Muse Code snapshot.",
            cause,
          }),
      ),
    );
    // Restarts lose the last report. Read it beside the status check, so a slow CLI cannot delay
    // readiness, and space retries: the CLI has no allowance until a session window is first used.
    // Retries wait until a client needs provider status; a refused one keeps its turn.
    const nextUsageReadAt = yield* Ref.make(0);
    const mayRetryUsageRead = Effect.map(
      Effect.all([
        host.shouldRunBackgroundWork({ type: "provider-status" }),
        host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
      ]),
      ([genericDemand, instanceDemand]) => genericDemand || instanceDemand,
    );
    yield* snapshot.streamChanges.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (provider) {
          if (provider.status !== "ready" || (yield* Ref.get(latestUsage))) return;
          const now = yield* Clock.currentTimeMillis;
          const readAt = yield* Ref.get(nextUsageReadAt);
          if (now < readAt || (readAt > 0 && !(yield* mayRetryUsageRead))) return;
          yield* Ref.set(nextUsageReadAt, now + USAGE_RETRY_MS);
          yield* (snapshot.refreshUsage?.() ?? Effect.void).pipe(Effect.ignoreCause({ log: true }));
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(MuseProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeMuseAdapter }) =>
        makeMuseAdapter({
          instanceId,
          settings: effectiveConfig,
          environment: processEnvironment,
          modelCatalog,
          ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
          continuationRequests,
          onUsageLimits: (report) =>
            usagePermit.withPermits(1)(
              Effect.gen(function* () {
                if (!(yield* storeUsage(report))) return;
                // A CLI read can store a newer report before this one is applied; end on the newest.
                let applied: ProviderUsageLimitsReport | undefined;
                let latest: ProviderUsageLimitsReport | undefined = report;
                while (latest && latest !== applied) {
                  yield* snapshot.applyUsageLimits({ ...latest, complete: true });
                  applied = latest;
                  latest = yield* Ref.get(latestUsage);
                }
              }),
            ),
        }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeMuseTextGeneration }) =>
          makeMuseTextGeneration(effectiveConfig, {
            environment: processEnvironment,
            modelCatalog,
          }),
        ),
      ),
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, resolveMaintenance },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
