import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeMuseTextGeneration } from "./textGeneration.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeMuseAdapterV2 } from "./adapter.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkMuseProviderStatus, makePendingMuseProvider } from "./status.ts";
import type { MuseAccountState } from "./protocol.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import { makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { enrichMuseSnapshot, latestMuseVersion, museMaintenance } from "./maintenance.ts";
import { makeMuseEnvironment } from "./sdk.ts";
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
const textEncoder = new TextEncoder();

interface MuseProbedAccount {
  readonly auth: ServerProvider["auth"];
  readonly noSubscription: boolean;
  readonly identity?: string;
  readonly credentialFingerprint?: string;
}

export type MuseDriverEnv =
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Digest.Digest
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
    const digest = yield* Digest.Digest;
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
    // Only a running CLI reports usage; status probes cannot fetch it.
    const latestUsage = yield* Ref.make<ProviderUsageLimitsReport | undefined>(undefined);
    // Usage reported while the last probe saw no subscription, held until a probe reads the login.
    const pendingUsage = yield* Ref.make<ProviderUsageLimitsReport | undefined>(undefined);
    // The account from the last status probe that could read one; usage reports are attributed to it.
    const probedAccount = yield* Ref.make<MuseProbedAccount | undefined>(undefined);
    const usagePermit = yield* Semaphore.make(1);
    const readProbedAccount = Effect.fn("MuseDriver.readProbedAccount")(function* (
      auth: ServerProvider["auth"],
      accountState: MuseAccountState | undefined,
    ) {
      const email = auth.email?.trim().toLowerCase();
      const label = auth.type === "accountLogin" ? auth.label?.trim().toLowerCase() : undefined;
      // Without an email, the login's label is the only account identity Muse shares across hosts.
      const credentialFingerprint =
        !email && label
          ? `account:${yield* digest.digestHex(
              Digest.sha256,
              textEncoder.encode(`muse-account-login\0${label}`),
            )}`
          : undefined;
      const identity = email ? `email:${email}` : label ? `label:${label}` : undefined;
      // Subscription usage belongs to an account login, never to an API key or a signed-out host.
      const noSubscription =
        auth.status === "unauthenticated" ||
        auth.type === "apiKey" ||
        accountState?.state === "loggedOut";
      return {
        auth,
        noSubscription,
        ...(identity ? { identity } : {}),
        ...(credentialFingerprint ? { credentialFingerprint } : {}),
      } satisfies MuseProbedAccount;
    });
    // Reads the probe's own auth, before a usage report's plan replaces its label.
    const withLatestUsage = Effect.fn("MuseDriver.withLatestUsage")(function* ({
      provider,
      account: rawAccount,
    }: {
      readonly provider: ServerProvider;
      readonly account: MuseAccountState | undefined;
    }) {
      const previous = yield* Ref.get(probedAccount);
      // Keep the last account only when account/read was unavailable or unrecognized; a known logout clears it.
      const keepPrevious = provider.auth.status === "unknown" && rawAccount?.state !== "loggedOut";
      const account = keepPrevious ? previous : yield* readProbedAccount(provider.auth, rawAccount);
      if (account !== previous) {
        const switched =
          previous !== undefined &&
          !previous.noSubscription &&
          previous.identity !== account?.identity;
        if (switched || account?.noSubscription) {
          yield* Ref.set(latestUsage, undefined);
          yield* Ref.set(pendingUsage, undefined);
        } else if (previous?.noSubscription) {
          // Usage reported since the host signed out came from the login this probe reads.
          yield* Ref.set(latestUsage, yield* Ref.getAndSet(pendingUsage, undefined));
        }
        yield* Ref.set(probedAccount, account);
      }
      const report = yield* Ref.get(latestUsage);
      if (!report) return provider;
      // The usage belongs to the last account read, so keep its email for pooling across hosts.
      const email = keepPrevious ? account?.auth.email : undefined;
      return {
        ...provider,
        auth:
          email || report.authLabel
            ? {
                ...provider.auth,
                ...(email ? { email } : {}),
                ...(report.authLabel ? { label: report.authLabel } : {}),
              }
            : provider.auth,
        usageLimits: makeUsageLimits({
          checkedAt: report.checkedAt,
          windows: report.windows,
          ...(account?.credentialFingerprint
            ? { credentialFingerprint: account.credentialFingerprint }
            : {}),
        }),
      } satisfies ServerProvider;
    }, usagePermit.withPermits(1));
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
        Effect.map(({ provider, account }) => ({ provider: stampIdentity(provider), account })),
        Effect.flatMap(withLatestUsage),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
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
    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeMuseAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      modelCatalog,
      ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
      continuationRequests,
      onUsageLimits: (report) =>
        usagePermit.withPermits(1)(
          Effect.gen(function* () {
            const account = yield* Ref.get(probedAccount);
            const retained = account?.noSubscription ? pendingUsage : latestUsage;
            const previous = yield* Ref.get(retained);
            if (previous && Date.parse(report.checkedAt) < Date.parse(previous.checkedAt)) return;
            yield* Ref.set(retained, report);
            if (account?.noSubscription) return;
            yield* Ref.set(pendingUsage, undefined);
            yield* snapshot.applyUsageLimits({
              ...report,
              complete: true,
              ...(account?.credentialFingerprint
                ? { credentialFingerprint: account.credentialFingerprint }
                : {}),
            });
          }),
        ),
    });
    const textGeneration = yield* makeMuseTextGeneration(effectiveConfig, {
      environment: processEnvironment,
      modelCatalog,
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, resolveMaintenance, refreshUsage: () => Effect.void },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
