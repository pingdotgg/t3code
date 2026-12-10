import type { ManagedPolicySummary } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
} from "@t3tools/shared/observability";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveRelayClientTracingConfig } from "./publicConfig.ts";

const relayClientTracingConfig = resolveRelayClientTracingConfig();

/**
 * `false` once the environment, server settings, or a managed policy opted out. Until the desktop
 * has read the login shell, a shell-profile opt-out is still unknown, so tracing stays off.
 */
export const allowedFor = (
  env: Readonly<Record<string, string | undefined>>,
  policy: ManagedPolicySummary | undefined,
  settingsTelemetryEnabled = true,
) =>
  policy?.limits?.telemetry !== false &&
  env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" &&
  isRelayTracingEnabled(env) &&
  settingsTelemetryEnabled;

const makeRelayLayer = <R = never>(
  resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  tracingConfig: RelayTracing.RelayClientTracingConfig | null,
  readFallbackTelemetryEnabled?: Effect.Effect<boolean, never, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const policy = yield* ManagedPolicy.ManagedPolicy;
      // Desktop shell discovery updates this record in place, so it is reread per span.
      const environment = yield* HostProcess.Environment;
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      let settingsTelemetryEnabled = true;
      let checkSendEnabled: Effect.Effect<boolean> | undefined;
      if (Option.isSome(serverSettings)) {
        const changes = yield* serverSettings.value.subscribeChanges;
        settingsTelemetryEnabled = yield* serverSettings.value.getSettings.pipe(
          Effect.map((current) => current.telemetryEnabled),
          Effect.orElseSucceed(() => false),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            settingsTelemetryEnabled = next.telemetryEnabled;
          }),
        ).pipe(Effect.forkScoped);
      } else if (readFallbackTelemetryEnabled !== undefined) {
        const fallbackContext = yield* Effect.context<R>();
        const readCurrent = readFallbackTelemetryEnabled.pipe(
          Effect.provideContext(fallbackContext),
          Effect.orElseSucceed(() => false),
        );
        settingsTelemetryEnabled = yield* readCurrent;
        // Headless CLI runs have no live settings service; re-read before each export batch so
        // an opt-out saved while login or relay work is active stops export immediately.
        checkSendEnabled = readCurrent.pipe(
          Effect.map((enabled) => {
            settingsTelemetryEnabled = enabled;
            return allowedFor(environment, undefined, enabled);
          }),
        );
      }
      return RelayTracing.layer(
        ManagedPolicy.deniedBy(policy, "telemetry") === undefined ? tracingConfig : null,
        // Never the operator's own `service.instance.id`: it names their machine for their receiver.
        { ...resource, serviceInstanceId: processServiceInstanceId() },
        {
          isEnabled: () => allowedFor(environment, undefined, settingsTelemetryEnabled),
          ...(checkSendEnabled === undefined ? {} : { checkSendEnabled }),
        },
      );
    }),
  );

/** Relay traces leave the machine for T3 Connect, so a policy with `telemetry: false` stops them. */
export const relayLayer = (
  resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  tracingConfig = relayClientTracingConfig,
) => makeRelayLayer(resource, tracingConfig);

export const headlessRelayLayer = (tracingConfig = relayClientTracingConfig) =>
  makeRelayLayer(
    {
      serviceName: "t3code-server",
      runtime: "node",
      attributes: nodeProcessRuntimeAttributes(),
      client: "headless-cli",
    },
    tracingConfig,
    ServerSettings.readServerSettingsFromDisk.pipe(
      Effect.map((settings) => settings.telemetryEnabled),
    ),
  );

export const layerHeadlessRelayClient = headlessRelayLayer();

export const layerServerRelayBroker = relayLayer({
  serviceName: "t3code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "environment-server",
  component: "relay-broker",
});
