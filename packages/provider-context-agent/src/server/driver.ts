/**
 * context-agent's server driver: the engine's `acp` bridge is spawned per
 * session, and the app's HTTP API answers the provider snapshot.
 *
 * @module provider-context-agent/server/driver
 */
import { TextGenerationError } from "@t3tools/contracts";
import { ContextAgentSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { type ContextAgentAdapterV2DriverEnv, makeContextAgentAdapterV2Driver } from "./adapter.ts";
import { CONTEXT_AGENT_DRIVER_KIND } from "./acpSupport.ts";
import { followEngineModelChanges } from "./engineEvents.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialContextAgentSnapshot,
  checkContextAgentProviderStatus,
  type ContextAgentEngineCatalog,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

const decodeContextAgentSettings = Schema.decodeSync(ContextAgentSettings);

const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: CONTEXT_AGENT_DRIVER_KIND,
  packageName: null,
});

// See `supportsTextGeneration` in status.ts.
const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "context-agent does not provide application text generation.",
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

export type ContextAgentDriverEnv =
  | ContextAgentAdapterV2DriverEnv
  | HttpClient.HttpClient
  | ProviderHost.ProviderHost;

export const ContextAgentDriver: ProviderDriver<ContextAgentSettings, ContextAgentDriverEnv> = {
  driverKind: CONTEXT_AGENT_DRIVER_KIND,
  metadata: {
    displayName: "context-agent",
    supportsMultipleInstances: false,
  },
  configSchema: ContextAgentSettings,
  defaultConfig: (): ContextAgentSettings => decodeContextAgentSettings({}),
  create: Effect.fn("ContextAgentDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const httpClient = yield* HttpClient.HttpClient;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: CONTEXT_AGENT_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: CONTEXT_AGENT_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      command: expandHomePath(config.command, yield* HostProcess.HomeDirectory),
    } satisfies ContextAgentSettings;
    // The status probe learns which T3 slug runs on which engine selection.
    const engineCatalog = yield* Ref.make<ContextAgentEngineCatalog>(new Map());
    const resolveMaintenance = () => Effect.succeed(MAINTENANCE);
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<ContextAgentSettings>
    >({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialContextAgentSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkContextAgentProviderStatus(
        effectiveConfig,
        httpClient,
        engineCatalog,
      ).pipe(Effect.map(stampIdentity)),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CONTEXT_AGENT_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the context-agent provider snapshot.",
            cause,
          }),
      ),
    );

    // The app announces model and sign-in changes, so its models show here at once instead of at
    // the next periodic check.
    if (enabled) {
      yield* followEngineModelChanges(
        httpClient,
        effectiveConfig.appUrl,
        Effect.asVoid(snapshot.refresh),
      ).pipe(Effect.forkScoped);
    }

    const orchestrationAdapter = yield* makeContextAgentAdapterV2Driver({
      settings: effectiveConfig,
      httpClient,
      engineCatalog: () => Ref.get(engineCatalog),
    })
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
              driver: CONTEXT_AGENT_DRIVER_KIND,
              instanceId,
              detail: "Failed to build the context-agent orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: CONTEXT_AGENT_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
