import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import {
  ClientCapabilities,
  Persistence,
  PlatformConnectionSource,
} from "@t3tools/client-runtime/platform";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { appAtomRegistry } from "../state/registry.ts";

const unsupported = (feature: string) =>
  new ConnectionBlockedError({
    reason: "unsupported",
    detail: `${feature} is not available in the React Nitro trial.`,
  });

// No network or app-state listeners in the alpha runtime; the session's own pings detect loss.
const layerConnectivity = Connectivity.layer({
  status: Effect.succeed("unknown"),
  changes: Stream.never,
});

const layerWakeups = Wakeups.layer({
  changes: managedRelayAccountChanges(appAtomRegistry).pipe(
    Stream.map(() => "credentials-changed" as const),
  ),
});

const layerCapabilities = Layer.succeedContext(
  Context.make(
    ClientCapabilities.CloudSession,
    ClientCapabilities.CloudSession.of({
      // Authorization compares sessions by reference, so this must return the atom's own object.
      identity: Effect.sync(() =>
        Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
      ),
      clerkToken: Effect.gen(function* () {
        const session = appAtomRegistry.get(managedRelaySessionAtom);
        if (session === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: "Sign in to T3 Connect to connect this environment.",
          });
        }
        const token = yield* session
          .readClerkToken()
          .pipe(
            Effect.mapError(
              (error) => new ConnectionTransientError({ reason: "network", detail: error.message }),
            ),
          );
        if (token === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: "The T3 Connect session is unavailable.",
          });
        }
        return token;
      }),
    }),
  ).pipe(
    Context.add(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({ bearerToken: Effect.succeedNone }),
    ),
    Context.add(ClientCapabilities.AnalyticsDevice, { id: Effect.succeedNone }),
    Context.add(
      ClientCapabilities.RelayDeviceIdentity,
      ClientCapabilities.RelayDeviceIdentity.of({ deviceId: Effect.succeedNone }),
    ),
    Context.add(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "T3 Code Nitro", deviceType: "mobile", os: "iOS", surface: "mobile" },
      }),
    ),
    Context.add(
      ClientCapabilities.SshEnvironmentGateway,
      ClientCapabilities.SshEnvironmentGateway.of({
        provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
          Effect.fail(unsupported("SSH")),
        ),
        prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
          Effect.fail(unsupported("SSH")),
        ),
        disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
          () => Effect.void,
        ),
      }),
    ),
  ),
);

const layerPlatformConnectionSource = Layer.succeed(
  PlatformConnectionSource.PlatformConnectionSource,
  PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty }),
);

// Every launch syncs from the server; an MMKV-backed cache is the next step for cold starts.
const layerEnvironmentCache = Layer.succeed(
  Persistence.EnvironmentCacheStore,
  Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("Persistence.EnvironmentCacheStore.loadShell")(() => Effect.succeedNone),
    saveShell: Effect.fn("Persistence.EnvironmentCacheStore.saveShell")(() => Effect.void),
    loadThread: Effect.fn("Persistence.EnvironmentCacheStore.loadThread")(() => Effect.succeedNone),
    saveThread: Effect.fn("Persistence.EnvironmentCacheStore.saveThread")(() => Effect.void),
    removeThread: Effect.fn("Persistence.EnvironmentCacheStore.removeThread")(() => Effect.void),
    loadServerConfig: Effect.fn("Persistence.EnvironmentCacheStore.loadServerConfig")(
      () => Effect.succeedNone,
    ),
    saveServerConfig: Effect.fn("Persistence.EnvironmentCacheStore.saveServerConfig")(
      () => Effect.void,
    ),
    loadVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.loadVcsRefs")(
      () => Effect.succeedNone,
    ),
    saveVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("Persistence.EnvironmentCacheStore.clear")(() => Effect.void),
  }),
);

export const layer = Layer.mergeAll(
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  layerEnvironmentCache,
);
