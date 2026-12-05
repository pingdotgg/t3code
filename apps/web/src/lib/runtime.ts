import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as PrimaryEnvironmentHttpClient from "../environments/primary/httpClient";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";

const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));

// shortcut: client-runtime's connection layer still requires these relay services; an empty
// relay URL makes the client a disabled stub. Delete once S5 removes relay from client-runtime.
const layerRelayRemoved = ManagedRelay.layer({ relayUrl: "", clientId: RelayWebClientId }).pipe(
  Layer.provideMerge(
    Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
      thumbprint: Effect.die("T3 Connect is not available."),
      createProof: Effect.fn("ManagedRelayDpopSigner.createProof")(function* () {
        return yield* Effect.die("T3 Connect is not available.");
      }),
    }),
  ),
  Layer.provide(layerHttpClient),
);

type RuntimeLayerSource =
  | typeof layerHttpClient
  | typeof Socket.layerWebSocketConstructorGlobal
  | typeof SecureRandom.layerWebCrypto
  | typeof layerRelayRemoved;

const primaryHttpRuntime = ManagedRuntime.make(
  PrimaryEnvironmentHttpClient.layer.pipe(Layer.provide(PrimaryEnvironmentHttpLayer.layer)),
);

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
  layerHttpClient,
  Socket.layerWebSocketConstructorGlobal,
  SecureRandom.layerWebCrypto,
  layerRelayRemoved,
);

const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);
