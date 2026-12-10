import { ProviderDriverKind, TextGenerationError } from "@t3tools/contracts";
import { KiroSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { loadStoredKiroCredentials, makeKiroAuth } from "./auth.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { type KiroAdapterV2DriverEnv, makeKiroAdapterV2Driver } from "./adapter.ts";
import {
  buildInitialKiroProviderSnapshot,
  checkKiroProviderStatus,
  kiroDefaultModelId,
} from "./status.ts";

const DRIVER_KIND = ProviderDriverKind.make("kiro");
const decodeKiroSettings = Schema.decodeSync(KiroSettings);
const KIRO_STORE_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "LOCALAPPDATA",
  "APPDATA",
] as const;

const sharedNativeStoreRefreshersByHost = new WeakMap<
  ProviderHost.ProviderHost["Service"],
  Map<string, Set<Effect.Effect<void>>>
>();

function readEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return env[name]?.trim() || undefined;
  const upper = name.toUpperCase();
  const entry = Object.entries(env).findLast(([key]) => key.toUpperCase() === upper);
  return entry?.[1]?.trim() || undefined;
}
// Kiro updates itself in the background (`kiro-cli update` reports only), so
// T3 offers no one-click update.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Kiro does not provide application text generation.",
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

export type KiroDriverEnv =
  | KiroAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | ProviderHost.ProviderHost;

export const KiroDriver: ProviderDriver<KiroSettings, KiroDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Kiro",
    supportsMultipleInstances: true,
  },
  configSchema: KiroSettings,
  defaultConfig: (): KiroSettings => decodeKiroSettings({}),
  create: Effect.fn("KiroDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* SecureRandom.SecureRandom;
    const host = yield* ProviderHost.ProviderHost;
    const credentials = yield* host.credentials("kiro", instanceId);
    let storedCredentials = yield* loadStoredKiroCredentials(credentials);
    const platform = yield* HostProcess.Platform;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const readConfiguredProcessEnv: Effect.Effect<{
      readonly platform: NodeJS.Platform;
      readonly env: NodeJS.ProcessEnv;
    }> = Effect.gen(function* () {
      const currentPlatform = yield* HostProcess.Platform;
      const hostEnv = yield* HostProcess.Environment;
      // A kiro-cli that Settings just installed is on the install script's folder, not this PATH.
      const env = yield* withVendorCliInstallPath(
        yield* mergeProviderInstanceEnvironment(environment, { ...hostEnv }),
      );
      return { platform: currentPlatform, env };
    });
    const hasConfiguredApiKey: Effect.Effect<boolean> = readConfiguredProcessEnv.pipe(
      Effect.map(({ env, platform: currentPlatform }) =>
        Boolean(readEnvValue(env, "KIRO_API_KEY", currentPlatform)),
      ),
    );
    const readCurrentProcessEnv: Effect.Effect<NodeJS.ProcessEnv> = readConfiguredProcessEnv.pipe(
      Effect.map(({ env, platform: currentPlatform }) => {
        const next: NodeJS.ProcessEnv = { ...env };
        if (storedCredentials?.kiroApiKey) {
          if (currentPlatform === "win32") {
            for (const key of Object.keys(next)) {
              if (key.toUpperCase() === "KIRO_API_KEY") delete next[key];
            }
          }
          next.KIRO_API_KEY = storedCredentials.kiroApiKey;
        }
        return next;
      }),
    );
    const storeProcessEnv = yield* mergeProviderInstanceEnvironment(environment, {
      ...(yield* HostProcess.Environment),
    });
    const credentialBinding = {
      owner: "provider" as const,
      key: `kiro:cli:${KIRO_STORE_ENV_KEYS.map((key) => {
        const value = readEnvValue(storeProcessEnv, key, platform);
        const resolved =
          value ??
          ((platform === "win32" && key === "USERPROFILE") ||
          (platform !== "win32" && key === "HOME")
            ? homeDirectory
            : null);
        if (resolved === null) return "-";
        const normalized = platform === "win32" ? resolved.toLowerCase() : resolved;
        return `=${encodeURIComponent(normalized)}`;
      }).join("&")}`,
    };
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = (draft: Parameters<ReturnType<typeof withInstanceIdentity>>[0]) => ({
      ...withInstanceIdentity({
        instanceId,
        driverKind: DRIVER_KIND,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      })(draft),
      setup: {
        canAuthenticate: true,
        canInstall: ["", "kiro-cli"].includes(config.binaryPath.trim()),
      },
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    } satisfies KiroSettings;
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<KiroSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialKiroProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: readCurrentProcessEnv.pipe(
        Effect.flatMap((currentEnv) => checkKiroProviderStatus(effectiveConfig, currentEnv)),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build Kiro snapshot.",
            cause,
          }),
      ),
    );

    // "Kiro default" selects the default the snapshot read from Kiro's model list.
    const orchestrationAdapter = yield* makeKiroAdapterV2Driver(
      snapshot.getSnapshot.pipe(Effect.map((current) => kiroDefaultModelId(current.models))),
      readCurrentProcessEnv,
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
              driver: DRIVER_KIND,
              instanceId,
              detail: "Failed to build Kiro orchestration adapter.",
              cause,
            }),
        ),
      );

    const refreshAfterAuthChange = snapshot.refresh.pipe(Effect.ignore);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        let byBinding = sharedNativeStoreRefreshersByHost.get(host);
        if (byBinding === undefined) {
          byBinding = new Map();
          sharedNativeStoreRefreshersByHost.set(host, byBinding);
        }
        let set = byBinding.get(credentialBinding.key);
        if (set === undefined) {
          set = new Set();
          byBinding.set(credentialBinding.key, set);
        }
        set.add(refreshAfterAuthChange);
        return { byBinding, set };
      }),
      ({ byBinding, set }) =>
        Effect.sync(() => {
          set.delete(refreshAfterAuthChange);
          if (set.size === 0) {
            byBinding.delete(credentialBinding.key);
          }
        }),
    );
    const refreshSharedAfterNativeAuthChange = Effect.suspend(() => {
      const peers = Array.from(
        sharedNativeStoreRefreshersByHost.get(host)?.get(credentialBinding.key) ?? [
          refreshAfterAuthChange,
        ],
      );
      return Effect.forEach(peers, (refresh) => refresh, {
        concurrency: "unbounded",
        discard: true,
      });
    });
    const kiroAuth = yield* makeKiroAuth({
      instanceId,
      binaryPath: effectiveConfig.binaryPath,
      readProcessEnv: readCurrentProcessEnv,
      hasConfiguredApiKey,
      credentials,
      credentialBinding,
      onCredentialsChanged: (stored) =>
        Effect.sync(() => {
          storedCredentials = stored;
        }),
      onAuthenticated: refreshAfterAuthChange,
      onNativeAuthenticated: refreshSharedAfterNativeAuthChange,
      onSignedOut: refreshSharedAfterNativeAuthChange,
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
      auth: kiroAuth.controller,
    } satisfies ProviderInstance;
  }),
};
