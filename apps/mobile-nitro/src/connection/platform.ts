import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  makeTunnelDeviceSeed,
  TUNNEL_DEVICE_SEED_STORAGE_KEY,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  managedRelayCredentialWakeups,
  managedRelaySessionAtom,
} from "@t3tools/client-runtime/relay";
import { e2eeTunnelUrl } from "@t3tools/shared/e2eeTunnel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import type { NetworkPath } from "app-t3platform";

import { m as mNow } from "../i18n/messages.ts";
import {
  currentAppState,
  currentNetworkPath,
  lastBackgroundDurationMs,
  onAppStateChange,
  onNetworkPathChange,
} from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { resolveNitroApplicationActiveWakeup } from "./appStateWakeups.ts";
import * as EnvironmentCache from "./cache.ts";
import * as EnvironmentOwnedData from "./environmentOwnedData.ts";

const unsupported = (feature: string) =>
  new ConnectionBlockedError({
    reason: "unsupported",
    detail: `${feature} environments are only available in the desktop app.`,
  });

const CLERK_TOKEN_TIMEOUT = "15 seconds";

const networkStatus = (path: NetworkPath) =>
  path.status === "online" || path.status === "offline" ? path.status : "unknown";

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(() => networkStatus(currentNetworkPath())),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const offer = (path: NetworkPath) => Queue.offerUnsafe(queue, networkStatus(path));
        const stopNetwork = onNetworkPathChange(offer);
        const stopAppState = onAppStateChange((state) => {
          if (state === "active") offer(currentNetworkPath());
        });
        return () => {
          stopNetwork();
          stopAppState();
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.asVoid),
  ),
});

const onlineKind = (path: NetworkPath) => (path.status === "online" ? path.kind : undefined);

/** Wake on interface moves too; online/offline alone misses Wi-Fi to cellular. */
const networkPathChanges = Stream.callback<"network-changed">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // The last one the device was online on: it is often offline for a moment in between.
      let previous = onlineKind(currentNetworkPath());
      return onNetworkPathChange((path) => {
        const kind = onlineKind(path);
        if (previous !== undefined && kind !== undefined && kind !== previous) {
          Queue.offerUnsafe(queue, "network-changed");
        }
        previous = kind ?? previous;
      });
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

// This module loads with the app, so it stands for when the process started.
const processStartedAtMs = Date.now();

const applicationActiveChanges = Stream.callback<
  "application-active-probe" | "application-active-long"
>((queue) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      let backgroundedAtMs = currentAppState() === "background" ? nowMs : null;
      // Only while the launch's own activation is still to come.
      let launchedAtMs: number | null = currentAppState() === "active" ? null : processStartedAtMs;
      return onAppStateChange((state) => {
        if (state === "background") {
          backgroundedAtMs = Date.now();
          return;
        }
        if (state !== "active") return;
        const wakeup = resolveNitroApplicationActiveWakeup({
          nativeBackgroundDurationMs: lastBackgroundDurationMs(),
          fallbackBackgroundedAtMs: backgroundedAtMs,
          nowMs: Date.now(),
          launchedAtMs,
        });
        backgroundedAtMs = null;
        launchedAtMs = null;
        if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
      });
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

const layerWakeups = Wakeups.layer({
  appState: { current: currentAppState, onChange: onAppStateChange },
  changes: Stream.mergeAll(
    [applicationActiveChanges, networkPathChanges, managedRelayCredentialWakeups(appAtomRegistry)],
    { concurrency: "unbounded" },
  ),
});

const storageError = (cause: unknown) =>
  new ClientCapabilities.E2eeTunnelForwardError({ reason: "unreachable", detail: String(cause) });

const deviceSeed = makeTunnelDeviceSeed({
  read: Effect.try({
    try: () => t3Platform().getSecureItem(TUNNEL_DEVICE_SEED_STORAGE_KEY),
    catch: storageError,
  }),
  write: (seed) =>
    Effect.try({
      try: () => t3Platform().setSecureItem(TUNNEL_DEVICE_SEED_STORAGE_KEY, seed),
      catch: storageError,
    }),
  randomBytes: (length) => new Uint8Array(t3Platform().randomBytes(length)),
});

const openForwarder = Effect.fn("ClientCapabilities.E2eeTunnel.forward")(function* (input: {
  readonly httpBaseUrl: string;
  readonly pin: string;
}) {
  const seed = yield* deviceSeed;
  // The native listener can die in the background; each connect reopens it, and proves the pin
  // with one handshake first.
  const opened = yield* Effect.tryPromise({
    try: () => t3Platform().openE2eeForwarder(e2eeTunnelUrl(input.httpBaseUrl), input.pin, seed),
    catch: (cause) =>
      new ClientCapabilities.E2eeTunnelForwardError({
        reason: "unreachable",
        detail: String(cause),
      }),
  });
  if (opened.errorCode !== "") {
    return yield* new ClientCapabilities.E2eeTunnelForwardError({
      reason: opened.errorCode === "ERR_E2EE_KEY_MISMATCH" ? "key-mismatch" : "unreachable",
      detail: opened.errorDetail,
    });
  }
  const local = new URL(input.httpBaseUrl);
  local.protocol = "http:";
  local.host = `127.0.0.1:${opened.port}`;
  return local.toString();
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
            detail: mNow(msg`Sign in to ${{ product: "T3 Connect" }} to connect this environment.`),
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
          Effect.timeoutOrElse({
            duration: CLERK_TOKEN_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: mNow(msg`The ${{ product: "T3 Connect" }} session is unavailable.`),
                  hop: "relay",
                }),
              ),
          }),
        );
        if (token === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: mNow(msg`The ${{ product: "T3 Connect" }} session is unavailable.`),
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
        metadata: {
          // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stored by the server
          label: "T3 Code Nitro",
          deviceType: "mobile",
          os: Platform.OS === "android" ? "Android" : "iOS",
          surface: "mobile",
        },
      }),
    ),
    Context.add(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(openForwarder),
      isForwarding: (input) =>
        Effect.sync(
          () =>
            String(t3Platform().e2eeForwarderPort(e2eeTunnelUrl(input.httpBaseUrl), input.pin)) ===
            new URL(input.localHttpBaseUrl).port,
        ),
    }),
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

export const layer = Layer.mergeAll(
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  EnvironmentCache.layer,
  EnvironmentCache.queryStoreLayer,
  EnvironmentOwnedData.layer,
);
