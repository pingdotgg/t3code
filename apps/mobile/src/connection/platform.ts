import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  type NetworkStatus,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import Constants from "expo-constants";
import * as Network from "expo-network";
import { msg } from "gt-react-native";
import { AppState } from "react-native";

import { m } from "../i18n/messages";
import { authClientMetadata } from "../lib/authClientMetadata";
import * as Runtime from "../lib/runtime";
import { flushBootSnapshotSync } from "../persistence/boot-snapshot";
import * as MobileStorage from "../persistence/mobile-storage";
import { appAtomRegistry } from "../state/atom-registry";
import { createMobileAppStateWakeupTracker } from "./app-state-wakeups";
import * as EnvironmentOwnedDataCleanup from "./environment-owned-data-cleanup";
import { refreshActiveLaunchHint } from "./launch-hint";
import { createMobileNetworkState } from "./network-state";
import * as ConnectionStorage from "./storage";

// Keep gt-react-native / i18n/messages referenced only inside error-formatting branches so
// inlineRequires never evaluates them on the happy path at cold start.
function formatSignInRequired(): string {
  return m(msg`Sign in to ${{ product: "T3 Connect" }} to connect this environment.`);
}

function formatRelaySessionUnavailable(): string {
  return m(msg`The ${{ product: "T3 Connect" }} session is unavailable.`);
}

function formatDeviceIdentityLoadFailed(cause: unknown): string {
  return m(msg`Could not load the mobile device identity: ${{ cause: String(cause) }}`);
}

function formatSshUnsupported(): string {
  return m(msg`${{ feature: "SSH" }} environments are only available in the desktop app.`);
}

const mobileNetworkState = createMobileNetworkState({
  getNetworkState: () => Network.getNetworkStateAsync(),
  addNetworkStateListener: (listener) => Network.addNetworkStateListener(listener),
  addAppStateListener: (listener) => AppState.addEventListener("change", listener),
});

// The registry reads the status when it builds. Answer from the read started with the module
// instead of waiting on native IPC; "unknown" connects as the network allows.
let latestNetworkStatus: NetworkStatus | undefined;
void mobileNetworkState.readNetworkState().then(
  (state) => {
    latestNetworkStatus ??=
      state.isConnected === true ? "online" : state.isConnected === false ? "offline" : "unknown";
  },
  () => {
    latestNetworkStatus ??= "unknown";
  },
);

const layerConnectivity = Layer.effect(
  Connectivity.Connectivity,
  Effect.gen(function* () {
    const shared = yield* Connectivity.Connectivity;
    return Connectivity.Connectivity.of({
      status: Effect.sync(() => latestNetworkStatus ?? "unknown"),
      // A subscriber may have read "unknown" before the launch read answered, so each one
      // starts with the shared read's answer, which never reports a state older than a change.
      changes: Stream.merge(Stream.fromEffect(shared.status), shared.changes).pipe(
        Stream.tap((status) =>
          Effect.sync(() => {
            latestNetworkStatus = status;
          }),
        ),
      ),
    });
  }),
).pipe(Layer.provide(mobileNetworkState.layerConnectivity));

const networkPathChanges = mobileNetworkState.networkPathChanges;

const layerWakeups = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      Stream.callback<"application-active-probe" | "application-active-long">((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const tracker = createMobileAppStateWakeupTracker({
              initialState: AppState.currentState,
              now: () => Date.now(),
              onBackground: () => {
                flushBootSnapshotSync();
                refreshActiveLaunchHint();
              },
              onWakeup: (wakeup) => {
                Queue.offerUnsafe(queue, wakeup);
              },
            });
            return AppState.addEventListener("change", (state) => {
              tracker.handleAppStateChange(state);
            });
          }),
          (subscription) => Effect.sync(() => subscription.remove()),
        ).pipe(Effect.asVoid),
      ),
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
      networkPathChanges,
    ],
    { concurrency: "unbounded" },
  ),
});

const layerCapabilities = Layer.effectContext(
  Effect.gen(function* () {
    const storage = yield* MobileStorage.MobileStorage;
    return Context.make(
      ClientCapabilities.CloudSession,
      ClientCapabilities.CloudSession.of({
        identity: Effect.sync(() =>
          Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
        ),
        clerkToken: Effect.gen(function* () {
          const session = appAtomRegistry.get(managedRelaySessionAtom);
          if (session === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              detail: formatSignInRequired(),
            });
          }
          const token = yield* session.readClerkToken().pipe(
            Effect.mapError(
              (error) =>
                new ConnectionTransientError({
                  reason: "network",
                  detail: error.message,
                }),
            ),
          );
          if (token === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              detail: formatRelaySessionUnavailable(),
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
                  detail: formatDeviceIdentityLoadFailed(cause),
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
      Context.add(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                detail: formatSshUnsupported(),
              }),
            ),
          ),
          prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                detail: formatSshUnsupported(),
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
