import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { HostYield } from "@t3tools/client-runtime/platform";
import { LocalNetworkBlockProbe, layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as PrimaryEnvironmentHttpClient from "../environments/primary/httpClient";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";

import * as Dpop from "../cloud/dpop";
import * as ManagedRelayLayer from "../cloud/managedRelayLayer";
import {
  relayTracingConsent,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "../cloud/publicConfig";
import * as ClientTracer from "../observability/clientTracer";
import { yieldToBrowserTask } from "./yieldToBrowserTask";

function configuredRelayUrl(): string {
  return resolveCloudPublicConfig().relayUrl ?? "http://relay.invalid";
}

const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));
const layerRelayTracing = RelayTracing.layer(
  resolveRelayTracingConfig(),
  {
    serviceName: "t3code-web",
    serviceVersion: import.meta.env.APP_VERSION,
    runtime: "browser",
    serviceInstanceId: ClientTracer.serviceInstanceId,
    client: typeof window !== "undefined" && window.desktopBridge ? "desktop" : "web",
  },
  { consent: relayTracingConsent },
).pipe(Layer.provide(layerHttpClient));

const layerLocalNetworkBlockProbe = Layer.succeed(LocalNetworkBlockProbe, {
  mayBeBlocked: Effect.fn("LocalNetworkBlockProbe.mayBeBlocked")(function* (url: string) {
    const checkLocalNetworkBlock =
      typeof window === "undefined" ? undefined : window.desktopBridge?.checkLocalNetworkBlock;
    if (checkLocalNetworkBlock === undefined) return false;
    return yield* Effect.promise(() => checkLocalNetworkBlock(url).catch(() => false));
  }),
});

type RuntimeLayerSource =
  | typeof layerHttpClient
  | typeof Dpop.layer
  | typeof Socket.layerWebSocketConstructorGlobal
  | typeof layerRelayTracing
  | typeof layerLocalNetworkBlockProbe
  | typeof ClientTracer.layer
  | ReturnType<typeof ManagedRelayLayer.layer>;

// A ManagedRuntime keeps a failed build forever. Provide this layer directly where a later attempt
// must recover, such as after the desktop app had no address for its server yet.
export const primaryHttpLayer = PrimaryEnvironmentHttpClient.layer.pipe(
  Layer.provide(PrimaryEnvironmentHttpLayer.layer),
);

const primaryHttpRuntime = ManagedRuntime.make(primaryHttpLayer);

export type PrimaryHttpEffectRunner = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => Promise<A>;

const livePrimaryHttpRunner: PrimaryHttpEffectRunner = (effect) =>
  primaryHttpRuntime.runPromise(effect);

let primaryHttpRunner = livePrimaryHttpRunner;

export const runPrimaryHttp = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => primaryHttpRunner(effect);

export function __setPrimaryHttpRunnerForTests(runner?: PrimaryHttpEffectRunner): void {
  primaryHttpRunner = runner ?? livePrimaryHttpRunner;
}

const layerRuntime = Layer.mergeAll(
  Layer.succeed(HostYield, yieldToBrowserTask),
  layerHttpClient,
  Dpop.layer,
  Socket.layerWebSocketConstructorGlobal,
  ClientTracer.layer,
  layerRelayTracing,
  layerLocalNetworkBlockProbe,
  ManagedRelayLayer.layer(configuredRelayUrl()).pipe(
    Layer.provide(Layer.mergeAll(layerHttpClient, Dpop.layer)),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);
