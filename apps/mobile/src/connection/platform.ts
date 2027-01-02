import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  makeTunnelDeviceSeed,
  TUNNEL_DEVICE_SEED_STORAGE_KEY,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import {
  managedRelayCredentialWakeups,
  managedRelaySessionAtom,
} from "@t3tools/client-runtime/relay";
import * as Clock from "effect/Clock";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { e2eeTunnelUrl } from "@t3tools/shared/e2eeTunnel";
import Constants from "expo-constants";
import * as ExpoCrypto from "expo-crypto";
import * as Network from "expo-network";
import * as SecureStore from "expo-secure-store";
import { AppState } from "react-native";

import { authClientMetadata } from "../lib/authClientMetadata";
import * as Runtime from "../lib/runtime";
import * as MobileStorage from "../persistence/mobile-storage";
import { appAtomRegistry } from "../state/atom-registry";
import { mobileApplicationActiveWakeup } from "./app-state-wakeups";
import { appState } from "./background-activity";
import * as EnvironmentOwnedDataCleanup from "./environment-owned-data-cleanup";
import { e2eeForwarderPort, openE2eeForwarder } from "./e2eeForwarder";
import { createMobileNetworkState } from "./network-state";
import * as ConnectionStorage from "./storage";

const mobileNetworkState = createMobileNetworkState({
  getNetworkState: () => Network.getNetworkStateAsync(),
  addNetworkStateListener: (listener) => Network.addNetworkStateListener(listener),
  addAppStateListener: (listener) => AppState.addEventListener("change", listener),
});

const storageError = (cause: unknown) =>
  new ClientCapabilities.E2eeTunnelForwardError({ reason: "unreachable", detail: String(cause) });

const deviceSeed = makeTunnelDeviceSeed({
  read: Effect.tryPromise({
    try: () => SecureStore.getItemAsync(TUNNEL_DEVICE_SEED_STORAGE_KEY),
    catch: storageError,
  }),
  write: (seed) =>
    Effect.tryPromise({
      try: () => SecureStore.setItemAsync(TUNNEL_DEVICE_SEED_STORAGE_KEY, seed),
      catch: storageError,
    }),
  // `getRandomBytes` falls back to Math.random in some development builds.
  randomBytes: (length) => ExpoCrypto.getRandomValues(new Uint8Array(length)),
});

const layerConnectivity = mobileNetworkState.layerConnectivity;
const networkPathChanges = mobileNetworkState.networkPathChanges;

const layerWakeups = Wakeups.layer({
  appState,
  changes: Stream.mergeAll(
    [
      Stream.callback<"application-active-probe" | "application-active-long">((queue) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            let backgroundedAtMs = AppState.currentState === "background" ? nowMs : null;
            return AppState.addEventListener("change", (state) => {
              if (state === "background") {
                backgroundedAtMs = Date.now();
                return;
              }
              if (state === "active") {
                const wakeup = mobileApplicationActiveWakeup(backgroundedAtMs, Date.now());
                if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
                backgroundedAtMs = null;
              }
            });
          }),
          (subscription) => Effect.sync(() => subscription.remove()),
        ).pipe(Effect.asVoid),
      ),
      managedRelayCredentialWakeups(appAtomRegistry),
      networkPathChanges,
    ],
    { concurrency: "unbounded" },
  ),
});

const layerCapabilities = Layer.effectContext(
  Effect.gen(function* () {
    const storage = yield* MobileStorage.MobileStorage;
    // Ahead of the first connect, whose socket carries its token in headers only if this is there.
    yield* storage.loadOrCreateAnalyticsDeviceId.pipe(Effect.ignore, Effect.forkScoped);
    return Context.make(
      ClientCapabilities.CloudSession,
      ClientCapabilities.CloudSession.of({
        identity: Effect.sync(() =>
          Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
        ),
        signIn: Effect.suspend(
          () => appAtomRegistry.get(managedRelaySessionAtom)?.signIn ?? Effect.succeedNone,
        ),
        clerkToken: Effect.gen(function* () {
          const session = appAtomRegistry.get(managedRelaySessionAtom);
          if (session === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              ...translatableDetail(
                msg`Sign in to ${{ product: "T3 Connect" }} to connect this environment.`,
              ),
            });
          }
          const token = yield* session.readClerkToken().pipe(
            Effect.mapError(
              (error) =>
                new ConnectionTransientError({
                  reason: "network",
                  detail: error.message,
                  hop: "relay",
                }),
            ),
          );
          if (token === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              ...translatableDetail(msg`The ${{ product: "T3 Connect" }} session is unavailable.`),
            });
          }
          return token;
        }),
      }),
    ).pipe(
      Context.add(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({
          bearerToken: Effect.succeedNone,
        }),
      ),
      Context.add(ClientCapabilities.AnalyticsDevice, {
        id: storage.loadOrCreateAnalyticsDeviceId.pipe(Effect.option),
      }),
      Context.add(
        ClientCapabilities.RelayDeviceIdentity,
        ClientCapabilities.RelayDeviceIdentity.of({
          deviceId: storage.loadOrCreateAgentAwarenessDeviceId.pipe(
            Effect.mapError(
              (cause) =>
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  ...translatableDetail(
                    msg`Could not load the mobile device identity: ${{ cause: String(cause) }}`,
                  ),
                }),
            ),
            Effect.asSome,
          ),
        }),
      ),
      Context.add(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({
          metadata: authClientMetadata(Constants.expoConfig?.version),
        }),
      ),
      Context.add(ClientCapabilities.E2eeTunnel, {
        forward: Option.some(
          Effect.fn("ClientCapabilities.E2eeTunnel.forward")(function* (input: {
            readonly httpBaseUrl: string;
            readonly pin: string;
          }) {
            const seed = yield* deviceSeed;
            const port = yield* Effect.tryPromise({
              // The native listener can die in the background; each connect reopens it, and
              // proves the pin with one handshake first.
              try: () => openE2eeForwarder(e2eeTunnelUrl(input.httpBaseUrl), input.pin, seed),
              catch: (cause) =>
                new ClientCapabilities.E2eeTunnelForwardError({
                  reason:
                    (cause as { readonly code?: unknown } | null)?.code === "ERR_E2EE_KEY_MISMATCH"
                      ? "key-mismatch"
                      : "unreachable",
                  detail: String(cause),
                }),
            });
            const local = new URL(input.httpBaseUrl);
            local.protocol = "http:";
            local.host = `127.0.0.1:${port}`;
            return local.toString();
          }),
        ),
        isForwarding: (input) =>
          Effect.sync(
            () =>
              String(e2eeForwarderPort(e2eeTunnelUrl(input.httpBaseUrl), input.pin)) ===
              new URL(input.localHttpBaseUrl).port,
          ),
      }),
      Context.add(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                ...translatableDetail(
                  msg`${{ feature: "SSH" }} environments are only available in the desktop app.`,
                ),
              }),
            ),
          ),
          prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                ...translatableDetail(
                  msg`${{ feature: "SSH" }} environments are only available in the desktop app.`,
                ),
              }),
            ),
          ),
          disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
            () => Effect.void,
          ),
        }),
      ),
    );
  }),
);

const layerPlatformConnectionSource = Layer.succeed(
  PlatformConnectionSource.PlatformConnectionSource,
  PlatformConnectionSource.PlatformConnectionSource.of({
    registrations: Stream.empty,
  }),
);

const layerProvidedConnectionStorage = ConnectionStorage.layer.pipe(Layer.provide(Runtime.layer));
const layerProvidedCapabilities = layerCapabilities.pipe(Layer.provide(Runtime.layer));

type ConnectionPlatformLayerSource =
  | typeof layerProvidedConnectionStorage
  | typeof Runtime.layer
  | typeof layerConnectivity
  | typeof layerWakeups
  | typeof layerProvidedCapabilities
  | typeof layerPlatformConnectionSource
  | typeof EnvironmentOwnedDataCleanup.layer;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  layerProvidedConnectionStorage,
  Runtime.layer,
  layerConnectivity,
  layerWakeups,
  layerProvidedCapabilities,
  layerPlatformConnectionSource,
  EnvironmentOwnedDataCleanup.layer,
);
