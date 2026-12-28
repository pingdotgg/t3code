import type { ServerProvider } from "@t3tools/contracts/server";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CopilotSettings } from "../settings.ts";
import type { CopilotAdapterDriverEnv } from "./adapter.ts";
import { makeCopilotAuth } from "./auth.ts";
import { CopilotProviderCapabilities } from "./capabilities.ts";
import { CopilotMaintenanceResolver } from "./maintenance.ts";
import { withCopilotAgents } from "./models.ts";
import {
  COPILOT_PROVIDER,
  CopilotSdk,
  copilotInstanceEnvironment,
  hasGitHubToken,
  type CopilotModel,
} from "./sdk.ts";
import {
  checkCopilotProvider,
  checkCopilotUsageLimits,
  discoverCopilotWorkspace,
  enrichCopilotSnapshot,
  makePendingCopilotProvider,
} from "./status.ts";
import { copilotUsageReader } from "./usage.ts";

const decodeSettings = Schema.decodeSync(CopilotSettings);

export type CopilotDriverEnv =
  | CopilotAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | SecureRandom.SecureRandom;

export const CopilotDriver: ProviderDriver<CopilotSettings, CopilotDriverEnv, Path.Path> = {
  usage: copilotUsageReader,
  driverKind: COPILOT_PROVIDER,
  metadata: {
    displayName: "GitHub Copilot",
    supportsMultipleInstances: true,
  },
  configSchema: CopilotSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("CopilotDriver.create")(function* ({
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
    const agentScope = yield* AgentScope;
    const copilotSdk = yield* CopilotSdk;
    // Copilot scans its directory for skills; the server's own is $HOME on packaged desktop.
    const probeCwd = path.join(host.paths.providerStatusCacheDir, "copilot-status-probe");
    const processEnv = yield* copilotInstanceEnvironment(environment);
    const usesOwnToken = hasGitHubToken(processEnv);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: COPILOT_PROVIDER,
      instanceId,
    });
    const stampIdentity = (snapshot: ServerProviderDraft): ServerProvider => ({
      ...snapshot,
      instanceId,
      driver: COPILOT_PROVIDER,
      ...(displayName ? { displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      setup: { canAuthenticate: !usesOwnToken, canInstall: false },
      continuation: { groupKey: continuationIdentity.continuationKey },
    });
    const settings = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies CopilotSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(CopilotMaintenanceResolver, {
        binaryPath: settings.binaryPath,
        env: processEnv,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );

    let models: ReadonlyArray<CopilotModel> = [];
    const orchestrationAdapter: ProviderInstance["orchestrationAdapter"] =
      yield* makeLazyProviderAdapter({
        instanceId,
        driver: COPILOT_PROVIDER,
        getCapabilities: () => Effect.succeed(CopilotProviderCapabilities),
        planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
        loadModule: () => import("./adapter.ts"),
        create: ({ makeCopilotAdapter }) =>
          makeCopilotAdapter({
            instanceId,
            binaryPath: settings.binaryPath,
            environment: processEnv,
            getModels: () => models,
            onUsageLimits: (update) => snapshot.applyUsageLimits(update),
          }),
      });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: COPILOT_PROVIDER,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeCopilotTextGeneration }) =>
          makeCopilotTextGeneration(settings, processEnv),
        ),
      ),
    });

    const checkProvider = fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(
      Effect.ignore,
      Effect.andThen(checkCopilotProvider(settings, processEnv, probeCwd, host.compatibility)),
      Effect.map((result) => {
        // An empty answer must not cut the context window of threads already running.
        if (result.models?.length) models = result.models;
        return stampIdentity(result.provider);
      }),
      Effect.provideService(CopilotSdk, copilotSdk),
      Effect.provideService(AgentScope, agentScope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const checkUsageLimits = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(checkCopilotUsageLimits(settings, processEnv, probeCwd)),
        Effect.provideService(CopilotSdk, copilotSdk),
        Effect.provideService(AgentScope, agentScope),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(settings);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CopilotSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (current) =>
        makePendingCopilotProvider(current.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings: current, snapshot: provider, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichCopilotSnapshot({
              snapshot: provider,
              maintenanceCapabilities,
              enableProviderUpdateChecks: current.enableProviderUpdateChecks,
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
            driver: COPILOT_PROVIDER,
            instanceId,
            detail: "Failed to build GitHub Copilot snapshot.",
            cause,
          }),
      ),
    );

    const auth = yield* makeCopilotAuth({
      instanceId,
      usesOwnToken,
      binaryPath: settings.binaryPath,
      environment: processEnv,
      cwd: probeCwd,
      onChanged: snapshot.refresh.pipe(Effect.ignore),
    });

    return {
      instanceId,
      driverKind: COPILOT_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        settings.enabled
          ? Effect.all({
              provider: snapshot.getSnapshot,
              workspace: discoverCopilotWorkspace(settings, processEnv, cwd).pipe(
                Effect.timeout("20 seconds"),
                Effect.provideService(AgentScope, agentScope),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: COPILOT_PROVIDER,
                      instanceId,
                      detail: "Failed to read GitHub Copilot skills and agents.",
                      cause,
                    }),
                ),
              ),
            }).pipe(
              Effect.map(({ provider, workspace: { skills, agents } }) => {
                if (agents === undefined) {
                  return { ...provider, skills, workspaceModelsPending: true };
                }
                const workspaceModels = withCopilotAgents(provider.models, agents);
                return {
                  ...provider,
                  skills,
                  slashCommandsPending: false,
                  ...(Equal.equals(workspaceModels, provider.models) ? {} : { workspaceModels }),
                };
              }),
            )
          : snapshot.getSnapshot,
      listsWorkspaceModels: true,
      orchestrationAdapter,
      textGeneration,
      auth,
    } satisfies ProviderInstance;
  }),
};
