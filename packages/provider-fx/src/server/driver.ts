import { TextGenerationError } from "@t3tools/contracts";
import { FxSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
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
import { makeFxAuth } from "./auth.ts";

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

export interface FxManagedExecutable {
  readonly executablePath: string;
  readonly fxHome: string;
  readonly source: "managed" | "local";
  readonly version: string;
}

export interface FxManagedInstallationService {
  readonly fxHome: string;
  readonly supported: boolean;
  readonly resolve: () => Effect.Effect<Option.Option<FxManagedExecutable>>;
  readonly acquire: () => Effect.Effect<Option.Option<FxManagedExecutable>, never, Scope.Scope>;
}

export class FxManagedInstallation extends Context.Service<
  FxManagedInstallation,
  FxManagedInstallationService
>()("@t3tools/provider-fx/server/driver/FxManagedInstallation") {}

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
    const fxInstallation = yield* Effect.serviceOption(FxManagedInstallation);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: FX_DRIVER_KIND,
      instanceId,
    });
    const stampInstanceIdentity = withInstanceIdentity({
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
    const usesDefaultBinary = ["", "fx"].includes(config.binaryPath.trim());
    const managedInstallation = usesDefaultBinary
      ? Option.getOrUndefined(fxInstallation)
      : undefined;
    const canInstall = usesDefaultBinary && (managedInstallation?.supported ?? false);
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => ({
      ...stampInstanceIdentity(provider),
      setup: { canAuthenticate: true, canInstall },
    });
    const fxEnvForExecutable = (exec: FxManagedExecutable | undefined): NodeJS.ProcessEnv =>
      exec?.source === "managed" && !processEnv.FX_HOME?.trim()
        ? { ...processEnv, FX_HOME: exec.fxHome }
        : processEnv;
    const acquireRuntimeConfig:
      | Effect.Effect<
          { readonly binaryPath: string; readonly environment: NodeJS.ProcessEnv },
          never,
          Scope.Scope
        >
      | undefined = managedInstallation
      ? managedInstallation.acquire().pipe(
          Effect.map(
            Option.match({
              onNone: () => ({
                binaryPath: effectiveConfig.binaryPath,
                environment: processEnv,
              }),
              onSome: (exec) =>
                exec.source === "managed"
                  ? {
                      binaryPath: exec.executablePath,
                      environment: fxEnvForExecutable(exec),
                    }
                  : {
                      binaryPath: effectiveConfig.binaryPath,
                      environment: processEnv,
                    },
            }),
          ),
        )
      : undefined;
    const withResolvedRuntime = <A, E, R>(
      run: (resolvedConfig: FxSettings, resolvedEnv: NodeJS.ProcessEnv) => Effect.Effect<A, E, R>,
    ) =>
      acquireRuntimeConfig === undefined
        ? run(effectiveConfig, processEnv)
        : Effect.scoped(
            acquireRuntimeConfig.pipe(
              Effect.flatMap(({ binaryPath, environment: resolvedEnv }) =>
                run({ ...effectiveConfig, binaryPath }, resolvedEnv),
              ),
            ),
          );
    const resolvePathMaintenance = yield* makeCachedProviderMaintenanceResolution(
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
    const resolveMaintenance = managedInstallation
      ? () =>
          managedInstallation
            .resolve()
            .pipe(
              Effect.flatMap((exec) =>
                Option.isSome(exec) && exec.value.source === "managed"
                  ? Effect.succeed({ provider: FX_DRIVER_KIND, packageName: null, update: null })
                  : resolvePathMaintenance(),
              ),
            )
      : resolvePathMaintenance;
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<FxSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialFxProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: withResolvedRuntime((resolvedConfig, resolvedEnv) =>
        checkFxProviderStatus(resolvedConfig, resolvedEnv),
      ).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      awaitEnrichmentOnRefresh: true,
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

    const orchestrationAdapter = yield* makeFxAdapterV2Driver(
      (cwd) =>
        withResolvedRuntime((resolvedConfig, resolvedEnv) =>
          readFxDefaultChoice(resolvedConfig, resolvedEnv, cwd),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      acquireRuntimeConfig,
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

    const auth = yield* makeFxAuth({
      instanceId,
      settings: effectiveConfig,
      cwd: host.paths.cwd,
      environment: processEnv,
      runtime:
        acquireRuntimeConfig ??
        Effect.succeed({ binaryPath: effectiveConfig.binaryPath, environment: processEnv }),
      onChanged: snapshot.refresh.pipe(Effect.ignore),
    });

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
              (managedInstallation
                ? managedInstallation
                    .resolve()
                    .pipe(
                      Effect.map((exec) =>
                        Option.isSome(exec) ? fxEnvForExecutable(exec.value) : processEnv,
                      ),
                    )
                : Effect.succeed(processEnv)
              ).pipe(
                Effect.flatMap((resolvedEnv) =>
                  discoverFxSkills({ cwd, environment: resolvedEnv }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fileSystem),
                    Effect.provideService(Path.Path, path),
                  ),
                ),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
      auth,
    } satisfies ProviderInstance;
  }),
};
