import { VibeSettings } from "../settings.ts";
import { ServerProviderUsageLimits } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { VibeAppServerClient } from "@t3tools/vibe-app-server/client";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeVibeTextGeneration } from "./textGeneration.ts";
import { makeVibeAdapterV2, type VibeAdapterV2Env } from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialVibeProviderSnapshot,
  checkVibeProviderStatus,
  readVibeAccountStatus,
  type VibeAccountStatus,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { fetchLatestVibeVersionFromPypi, makeVibeMaintenanceResolver } from "./maintenance.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { VIBE_PROVIDER, resolveVibeInstanceEnvironment } from "./appServerSupport.ts";
import { vibeUsageReader, type VibeUsageEnv } from "./usage.ts";

const decodeVibeSettings = Schema.decodeSync(VibeSettings);
const decodeSavedAllowance = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerProviderUsageLimits),
);
const DRIVER_KIND = VIBE_PROVIDER;

export type VibeDriverEnv =
  | VibeAdapterV2Env
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path
  | ProviderHost.ProviderHost;

export const VibeDriver: ProviderDriver<VibeSettings, VibeDriverEnv, VibeUsageEnv> = {
  driverKind: DRIVER_KIND,
  usage: vibeUsageReader,
  metadata: {
    displayName: "Vibe",
    supportsMultipleInstances: true,
  },
  configSchema: VibeSettings,
  defaultConfig: (): VibeSettings => decodeVibeSettings({}),
  create: Effect.fn("VibeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const { cwd } = host.paths;
    const hostEnvironment = yield* HostProcess.Environment;
    const processEnv = yield* resolveVibeInstanceEnvironment(environment, hostEnvironment);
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
    const effectiveConfig = { ...config, enabled } satisfies VibeSettings;
    // Vibe ships as the PyPI package `mistral-vibe`; only an installer proven to own the effective
    // `vibe-app-server` binary (uv's receipt, Homebrew's keg) gets an executable update command.
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(
        makeVibeMaintenanceResolver(
          fetchLatestVibeVersionFromPypi().pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
        ),
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
        },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const textGeneration = yield* makeVibeTextGeneration(effectiveConfig, processEnv).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    // Vibe reports the allowance only through a live session, so keep the last reading across restarts.
    const allowancePath = path.join(
      host.paths.providerStatusCacheDir,
      `vibe-allowance-${encodeURIComponent(instanceId)}.json`,
    );
    const savedAllowance = yield* fileSystem.readFileString(allowancePath).pipe(
      Effect.flatMap(decodeSavedAllowance),
      Effect.orElseSucceed(() => undefined),
    );
    const account = yield* Ref.make<VibeAccountStatus | undefined>(
      savedAllowance && { auth: { status: "unknown" }, usageLimits: savedAllowance },
    );
    const saveAllowance = (usageLimits: ServerProviderUsageLimits | undefined) =>
      usageLimits === undefined
        ? Effect.void
        : writeFileStringAtomically({
            filePath: allowancePath,
            contents: JSON.stringify(usageLimits),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.ignore,
          );
    const providerScope = yield* Effect.scope;
    const attachedSessions = new Map<VibeAppServerClient, () => string | undefined>();
    const accountReadLock = yield* Semaphore.make(1);
    const readLiveAccount = Effect.fn("VibeDriver.readLiveAccount")(function* () {
      for (const [client, getSessionId] of Array.from(attachedSessions).reverse()) {
        const sessionId = getSessionId();
        if (sessionId === undefined) continue;
        const status = yield* readVibeAccountStatus(client, sessionId).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.orElseSucceed(() => undefined),
        );
        if (status?._tag !== "Some" || status.value.auth.status === "unknown") continue;
        if (attachedSessions.get(client) !== getSessionId || getSessionId() !== sessionId) {
          return undefined;
        }
        const previous = yield* Ref.get(account);
        const fingerprint = status.value.usageLimits?.credentialFingerprint;
        const keepAllowance =
          status.value.auth.status === "authenticated" &&
          status.value.usageLimits?.unavailable?.reason === "unsupported" &&
          fingerprint !== undefined &&
          previous?.usageLimits?.credentialFingerprint === fingerprint &&
          (previous.usageLimits?.windows.length ?? 0) > 0;
        const sample = keepAllowance
          ? { ...status.value, usageLimits: previous?.usageLimits }
          : status.value;
        yield* Ref.set(account, sample);
        yield* saveAllowance(sample.usageLimits);
        return sample;
      }
      return undefined;
    }, accountReadLock.withPermits(1));
    const checkProvider = readLiveAccount().pipe(
      Effect.andThen(checkVibeProviderStatus(effectiveConfig, processEnv, cwd, Ref.get(account))),
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<VibeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialVibeProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      checkUsageLimits: readLiveAccount().pipe(
        Effect.map((status) => status && { usageLimits: status.usageLimits, auth: status.auth }),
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
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Mistral Vibe snapshot.",
            cause,
          }),
      ),
    );

    const refreshAttachedAccount = Effect.gen(function* () {
      const current = yield* snapshot.getSnapshot;
      if (current.auth.status === "unauthenticated") yield* readLiveAccount();
      else yield* snapshot.refreshUsage!();
      const latest = yield* Ref.get(account);
      if (latest && !Equal.equals(latest.auth, current.auth)) yield* snapshot.refresh;
    });

    const orchestrationAdapter = yield* makeVibeAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnv,
      onSessionAuthenticationRequired: Ref.set(account, {
        auth: { status: "unauthenticated", type: "vibe", label: "Vibe" },
        usageLimits: undefined,
      }).pipe(
        accountReadLock.withPermits(1),
        Effect.andThen(snapshot.refresh.pipe(Effect.forkIn(providerScope))),
        Effect.asVoid,
      ),
      onSessionAttached: Effect.fn("VibeDriver.onSessionAttached")(
        function* (client, getSessionId) {
          if (attachedSessions.has(client)) {
            attachedSessions.delete(client);
            attachedSessions.set(client, getSessionId);
          } else {
            yield* Effect.acquireRelease(
              Effect.sync(() => attachedSessions.set(client, getSessionId)),
              () => Effect.sync(() => void attachedSessions.delete(client)),
            );
          }
          yield* refreshAttachedAccount.pipe(Effect.forkScoped);
        },
      ),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(SecureRandom.SecureRandom, random),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Mistral Vibe orchestration adapter.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: {
        ...snapshot,
        refreshUsage: Effect.fn("VibeDriver.refreshUsage")(function* () {
          if ((yield* snapshot.getSnapshot).auth.status === "unauthenticated") {
            yield* snapshot.refresh;
            return;
          }
          yield* snapshot.refreshUsage!();
          const sample = yield* Ref.get(account);
          if (sample?.auth.status !== "unauthenticated") return;
          if ((yield* snapshot.getSnapshot).auth.status !== "unauthenticated") {
            yield* snapshot.refresh;
          }
        }),
      },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
