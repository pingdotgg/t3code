import {
  type ServerProviderAuth,
  type ServerProviderSubProvider,
  type ServerProviderUsageLimits,
  TextGenerationError,
} from "@t3tools/contracts";
import { FxSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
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
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { FxAdapterDriverEnv } from "./adapter.ts";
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
import { FX_DRIVER_KIND, FxProviderCapabilities } from "./constants.ts";

const USAGE_CACHE_STALE_MS = 4 * 60_000;

/**
 * Tracks the Gateway team and signed-in sub-provider set so cached usage limits
 * are invalidated when any individual backend signs in, signs out, or switches team.
 */
const fxUsageAuthKey = (
  auth: ServerProviderAuth,
  subProviders: ReadonlyArray<ServerProviderSubProvider> | undefined,
): string => {
  const signedInBackends = (subProviders ?? [])
    .filter((subProvider) => subProvider.unavailableReason === undefined)
    .map((subProvider) => subProvider.name)
    .toSorted();
  return `${auth.workspaceId ?? ""}|${signedInBackends.join(",")}`;
};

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
  | FxAdapterDriverEnv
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
    // Keep the last probed usage limits per instance keyed by auth state + generation so
    // periodic health checks preserve existing bars without blocking on `fx usage`, stale
    // in-flight probes cannot repopulate after sign-out/switch, and partial failures or
    // aged snapshots schedule a background refresh.
    const cachedUsageRef = yield* Ref.make<{
      readonly generation: number;
      readonly authKey: string | undefined;
      readonly usageLimits: ServerProviderUsageLimits | undefined;
      readonly needsBackgroundRefresh: boolean;
      readonly retryOnNextHealthCheck: boolean;
    }>({
      generation: 0,
      authKey: undefined,
      usageLimits: undefined,
      needsBackgroundRefresh: false,
      retryOnNextHealthCheck: false,
    });
    const autoUsageRefreshStateRef = yield* Ref.make<{
      readonly ownerToken: number | null;
      readonly nextToken: number;
      readonly rerun: boolean;
    }>({ ownerToken: null, nextToken: 1, rerun: false });
    const checkProvider = checkFxProviderStatus(effectiveConfig, processEnv).pipe(
      Effect.flatMap((draft) =>
        Effect.gen(function* () {
          if (!draft.enabled || !draft.installed || draft.auth.status === "unauthenticated") {
            yield* Ref.update(cachedUsageRef, (previous) => ({
              generation: previous.generation + 1,
              authKey: undefined,
              usageLimits: undefined,
              needsBackgroundRefresh: false,
              retryOnNextHealthCheck: false,
            }));
            return draft;
          }
          const nextAuthKey = fxUsageAuthKey(draft.auth, draft.subProviders);
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const cached = yield* Ref.modify(cachedUsageRef, (previous) => {
            if (previous.authKey !== nextAuthKey) {
              const next = {
                generation: previous.generation + 1,
                authKey: nextAuthKey,
                usageLimits: undefined,
                needsBackgroundRefresh: true,
                retryOnNextHealthCheck: false,
              };
              return [next, next] as const;
            }
            const checkedAtMs =
              previous.usageLimits === undefined
                ? Number.NaN
                : Date.parse(previous.usageLimits.checkedAt);
            const stale =
              previous.usageLimits === undefined ||
              !Number.isFinite(checkedAtMs) ||
              nowMs - checkedAtMs >= USAGE_CACHE_STALE_MS;
            const next =
              stale || previous.retryOnNextHealthCheck
                ? {
                    ...previous,
                    needsBackgroundRefresh: true,
                    retryOnNextHealthCheck: false,
                  }
                : previous;
            return [next, next] as const;
          });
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
    const checkUsageLimits = Effect.gen(function* () {
      const startGeneration = (yield* Ref.get(cachedUsageRef)).generation;
      const result = yield* readFxUsageLimits(effectiveConfig, processEnv).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const stale = yield* Ref.modify(cachedUsageRef, (previous) => {
        // Ignore stale probes that started before a sign-out, team switch, or backend change.
        if (previous.generation !== startGeneration) return [true, previous] as const;
        const [previousTeam = "", previousBackends = ""] = (previous.authKey ?? "").split("|");
        const teamChanged =
          result.auth?.workspaceId !== undefined &&
          previousTeam !== "" &&
          result.auth.workspaceId !== previousTeam;
        const retained =
          !teamChanged &&
          result.usageLimits?.unavailable?.reason === "probeFailed" &&
          previous.usageLimits !== undefined &&
          previous.usageLimits.unavailable === undefined;
        const nextAuthKey =
          result.auth?.workspaceId !== undefined && previous.authKey !== undefined
            ? `${result.auth.workspaceId}|${previousBackends}`
            : previous.authKey;
        return [
          false,
          {
            ...previous,
            authKey: nextAuthKey,
            usageLimits: retained ? previous.usageLimits : result.usageLimits,
            // Defer partial-failure recovery to the next periodic health check so
            // `refreshUsage`'s own snapshot publication never triggers a tight retry loop.
            needsBackgroundRefresh: false,
            retryOnNextHealthCheck: result.hadPartialFailure === true,
          },
        ] as const;
      });
      return stale ? { usageLimits: undefined } : result;
    });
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

    const scheduleAutoUsageRefresh = Effect.gen(function* () {
      const token = yield* Ref.modify(autoUsageRefreshStateRef, (state) => {
        if (state.ownerToken !== null) {
          return [null, { ...state, rerun: true }] as const;
        }
        const nextToken = state.nextToken;
        return [
          nextToken,
          { ownerToken: nextToken, nextToken: nextToken + 1, rerun: false },
        ] as const;
      });
      if (token === null) return;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          while (true) {
            yield* host.awaitServerReady ?? Effect.void;
            const current = yield* snapshot.getSnapshot;
            const cached = yield* Ref.get(cachedUsageRef);
            if (
              current.enabled &&
              current.installed &&
              current.auth.status === "authenticated" &&
              (current.usageLimits === undefined || cached.needsBackgroundRefresh)
            ) {
              yield* snapshot.refreshUsage?.() ?? Effect.void;
            }
            const shouldRerun = yield* Ref.modify(autoUsageRefreshStateRef, (state) => {
              if (state.ownerToken !== token) return [false, state] as const;
              return state.rerun
                ? ([true, { ...state, rerun: false }] as const)
                : ([false, { ...state, ownerToken: null, rerun: false }] as const);
            });
            if (!shouldRerun) return;
          }
        }),
        Ref.update(autoUsageRefreshStateRef, (state) =>
          state.ownerToken === token ? { ...state, ownerToken: null, rerun: false } : state,
        ),
      );
    }).pipe(Effect.ignoreCause({ log: true }));

    // Subscribe before checking `getSnapshot` so neither an early initial check nor a later
    // team/backend switch is missed, and fork each refresh so the stream stays responsive.
    yield* snapshot.streamChanges.pipe(
      Stream.runForEach((next) =>
        next.enabled && next.installed && next.auth.status === "authenticated"
          ? Ref.get(cachedUsageRef).pipe(
              Effect.flatMap((cached) =>
                next.usageLimits === undefined || cached.needsBackgroundRefresh
                  ? Effect.forkScoped(scheduleAutoUsageRefresh).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            )
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
    yield* Effect.forkScoped(scheduleAutoUsageRefresh);

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: FX_DRIVER_KIND,
      getCapabilities: () => Effect.succeed(FxProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeFxAdapterDriver }) =>
        makeFxAdapterDriver((cwd) =>
          readFxDefaultChoice(effectiveConfig, processEnv, cwd).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ).create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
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
