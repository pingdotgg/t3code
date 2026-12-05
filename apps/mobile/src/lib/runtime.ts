import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as ExpoCrypto from "expo-crypto";

import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayMobileClientId } from "@t3tools/contracts/relay";

import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const layerHttpClient = layerRemoteHttpClient(fetch);

// shortcut: client-runtime's connection layer still requires these relay services; an empty
// relay URL makes the client a disabled stub. Delete once S5 removes relay from client-runtime.
const layerRelayRemoved = ManagedRelay.layer({ relayUrl: "", clientId: RelayMobileClientId }).pipe(
  Layer.provideMerge(
    Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
      thumbprint: Effect.die("T3 Connect is not available."),
      createProof: Effect.fn("ManagedRelayDpopSigner.createProof")(function* () {
        return yield* Effect.die("T3 Connect is not available.");
      }),
    }),
  ),
);

// Hermes has no SubtleCrypto, so Effect's WebCrypto layer cannot back this service.
const layerSecureRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make(ExpoCrypto.getRandomBytes),
);

type RuntimeLayerSource =
  | typeof NativeWebSocket.layer
  | typeof layerRelayRemoved
  | typeof layerSecureRandom
  | typeof layerHttpClient
  | typeof Persistence.layer;

const layerRuntime = Layer.mergeAll(NativeWebSocket.layer, layerRelayRemoved).pipe(
  Layer.provideMerge(layerSecureRandom),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(Layer.effectDiscard(Effect.promise(whenProtectedDataAvailable))),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
