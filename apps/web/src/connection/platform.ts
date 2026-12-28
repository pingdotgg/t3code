import { getMessages, msg } from "gt-react";
import {
  ClientCapabilities,
  PlatformConnectionSource,
  Persistence,
} from "@t3tools/client-runtime/platform";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type ConnectionAttemptError,
  type ConnectionRoute,
  ConnectionTransientError,
  Connectivity,
  mapRemoteEnvironmentError,
  type PlatformConnectionRegistration,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  routeKeepsItsHost,
  sshTargetKey,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import {
  bootstrapRemoteBearerSession,
  RemoteEnvironmentAuthorization,
} from "@t3tools/client-runtime/authorization";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { clearIssueCommentDraftsEnvironment } from "@t3tools/client-runtime/state/issues";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { APP_VERSION } from "../branding";
import { readRunningAppVersion } from "../state/desktopUpdate";
import { getClientLabs, getClientTelemetryTier } from "../cloud/publicConfig";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import {
  readPrimaryEnvironmentTarget,
  type PrimaryEnvironmentTarget,
} from "../environments/primary/target";
import { clearComposerDraftsEnvironment } from "../composerDraftStore";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  desktopLocalConnectionId,
  readDesktopBootstrapsResult,
  type DesktopBootstrapsRead,
} from "./desktopLocal";
import * as ConnectionStorage from "./storage";
import { browserThreadTriageOutboxStore } from "./threadTriageOutboxStore";
import { clientPresentationMetadata } from "./clientMetadata";
import { translatableDetail } from "@t3tools/client-runtime/errors";

function currentNetworkStatus(): "unknown" | "offline" | "online" {
  if (typeof navigator === "undefined") {
    return "unknown";
  }
  return navigator.onLine ? "online" : "offline";
}

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(currentNetworkStatus),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const online = () => Queue.offerUnsafe(queue, "online");
        const offline = () => Queue.offerUnsafe(queue, "offline");
        window.addEventListener("online", online);
        window.addEventListener("offline", offline);
        return { online, offline };
      }),
      ({ online, offline }) =>
        Effect.sync(() => {
          window.removeEventListener("online", online);
          window.removeEventListener("offline", offline);
        }),
    ).pipe(Effect.asVoid),
  ),
});

interface NetworkInformationLike extends EventTarget {
  readonly type?: string;
}

export interface WebWakeupTrackerClock {
  readonly wallNowMs: () => number;
  readonly monotonicNowMs: () => number | null;
}

export function createWebVisibilityWakeupTracker(input: {
  readonly isInView: () => boolean;
  readonly clock?: WebWakeupTrackerClock;
}) {
  const clock: WebWakeupTrackerClock = input.clock ?? {
    wallNowMs: () => Date.now(),
    monotonicNowMs: () => (typeof performance === "undefined" ? null : performance.now()),
  };
  const readClockOffset = () => {
    const monotonic = clock.monotonicNowMs();
    return monotonic === null ? null : clock.wallNowMs() - monotonic;
  };
  let inView = input.isInView();
  let clockOffsetMs = readClockOffset();
  const syncClockOffset = () => {
    clockOffsetMs = readClockOffset();
  };
  const consumeSleepDriftMs = () => {
    const nextOffset = readClockOffset();
    const sleepDriftMs =
      nextOffset !== null && clockOffsetMs !== null ? nextOffset - clockOffsetMs : 0;
    if (nextOffset !== null) clockOffsetMs = nextOffset;
    return sleepDriftMs;
  };

  return {
    onSystemResume(): "application-active-long" {
      inView = input.isInView();
      syncClockOffset();
      return "application-active-long";
    },
    onVisibilityChange(): "application-active" | "application-active-long" | null {
      const nextInView = input.isInView();
      if (nextInView === inView) return null;
      inView = nextInView;
      if (!nextInView) {
        syncClockOffset();
        return null;
      }
      // Hidden tabs are not suspended; promote to a long-resume replacement only when the wall
      // clock jumped ahead of the monotonic clock (actual OS sleep while hidden).
      return consumeSleepDriftMs() >= Wakeups.LONG_BACKGROUND_AFTER_MS
        ? "application-active-long"
        : "application-active";
    },
    onPageShow(persisted: boolean): "application-active-long" | null {
      if (!persisted) return null;
      inView = input.isInView();
      syncClockOffset();
      return "application-active-long";
    },
    onDocumentResume(): "application-active-long" {
      inView = input.isInView();
      syncClockOffset();
      return "application-active-long";
    },
    onFocus(): "application-active-long" | "application-focused" | null {
      if (!input.isInView()) return null;
      return consumeSleepDriftMs() >= Wakeups.LONG_BACKGROUND_AFTER_MS
        ? "application-active-long"
        : "application-focused";
    },
  };
}

function createOnlinePathChangeTracker(initiallyOnline: boolean) {
  let wasOnline = initiallyOnline;
  return {
    onOffline(): void {
      wasOnline = false;
    },
    onOnline(): "network-changed" | null {
      const alreadyOnline = wasOnline;
      wasOnline = true;
      return alreadyOnline ? "network-changed" : null;
    },
  };
}

// change also fires for same-network bandwidth and latency estimates; count only type changes.
// online while already online signals an interface switch without duplicating layerConnectivity's
// offline -> online transition.
const networkPathChanges = Stream.callback<"network-changed">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const connection =
        typeof navigator === "undefined"
          ? undefined
          : (navigator as Navigator & { readonly connection?: NetworkInformationLike }).connection;
      let connectionListener: (() => void) | undefined;
      if (connection?.type !== undefined) {
        let previous = connection.type;
        connectionListener = () => {
          const type = connection.type;
          if (type === undefined || type === previous) return;
          previous = type;
          Queue.offerUnsafe(queue, "network-changed");
        };
        connection.addEventListener("change", connectionListener);
      }
      const onlineTracker = createOnlinePathChangeTracker(currentNetworkStatus() === "online");
      const onOnline = () => {
        const wakeup = onlineTracker.onOnline();
        if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
      };
      const onOffline = () => {
        onlineTracker.onOffline();
      };
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      return { connection, connectionListener, onOnline, onOffline };
    }),
    ({ connection, connectionListener, onOnline, onOffline }) =>
      Effect.sync(() => {
        if (connection !== undefined && connectionListener !== undefined) {
          connection.removeEventListener("change", connectionListener);
        }
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }),
  ).pipe(Effect.asVoid),
);

const layerWakeups = Layer.effect(
  Wakeups.ConnectionWakeups,
  Stream.mergeAll(
    [
      Stream.callback<"application-active" | "application-active-long" | "application-focused">(
        (queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const tracker = createWebVisibilityWakeupTracker({
                isInView: () => isPageInView(window),
              });
              // A lid wake can leave the window visible and the old socket open but silent.
              const unsubscribeResume = window.desktopBridge?.onSystemResume?.(() => {
                Queue.offerUnsafe(queue, tracker.onSystemResume());
              });
              // Use page visibility (same as subscribePageReturn) so hiding the main desktop window
              // while a popped-out thread window stays active does not trigger application-active-long.
              const unsubscribeVisibility = subscribePageInView(() => {
                const wakeup = tracker.onVisibilityChange();
                if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
              }, window);
              const onPageShow = (event: PageTransitionEvent) => {
                const wakeup = tracker.onPageShow(event.persisted);
                if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
              };
              const onDocumentResume = () => {
                Queue.offerUnsafe(queue, tracker.onDocumentResume());
              };
              // A window left visible beside another app never fires visibilitychange when refocused.
              const onFocus = () => {
                const wakeup = tracker.onFocus();
                if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
              };
              window.addEventListener("pageshow", onPageShow);
              document.addEventListener("resume", onDocumentResume);
              window.addEventListener("focus", onFocus);
              return () => {
                unsubscribeResume?.();
                unsubscribeVisibility();
                window.removeEventListener("pageshow", onPageShow);
                document.removeEventListener("resume", onDocumentResume);
                window.removeEventListener("focus", onFocus);
              };
            }),
            (unsubscribe) => Effect.sync(() => unsubscribe()),
          ).pipe(Effect.asVoid),
      ),
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
      networkPathChanges,
    ],
    { concurrency: "unbounded" },
  ).pipe(
    // All environments and subscriptions share one Electron listener.
    Stream.share({ capacity: "unbounded" }),
    Effect.map((changes) => ({ changes })),
  ),
);

export function currentClientMetadata() {
  return clientPresentationMetadata({
    appVersion: APP_VERSION,
    hosted: isHostedStaticApp(),
    identity: {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    },
    desktopBridge: window.desktopBridge,
  });
}

function sshPreparationError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.toLowerCase().includes("cancel")) {
    return new ConnectionBlockedError({
      reason: "authentication",
      detail: message,
    });
  }
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    ...translatableDetail(msg`Could not prepare the SSH environment: ${{ message }}`),
  });
}

// IPC keeps running after its waiter is interrupted. A retry can adopt only
// that interrupted waiter's unfinished setup.
const pendingSshSetups = new Map<
  string,
  { readonly promise: Promise<DesktopSshEnvironmentBootstrap>; signal: AbortSignal }
>();

const releaseSshTunnelClaim = (bridge: DesktopBridge, claim: string) =>
  Effect.tryPromise({
    try: () => bridge.releaseSshTunnelClaim(claim),
    catch: sshPreparationError,
  }).pipe(Effect.ignore({ log: "Warn" }));

const sshSetupKey = (target: DesktopSshEnvironmentTarget, claimTunnel: boolean) =>
  `${claimTunnel}:${sshTargetKey(target)}`;

const ensureDesktopSshEnvironment = (
  bridge: DesktopBridge,
  target: DesktopSshEnvironmentTarget,
  claimTunnel: boolean,
) =>
  Effect.tryPromise({
    try: (signal) => {
      const key = sshSetupKey(target, claimTunnel);
      const pending = pendingSshSetups.get(key);
      if (pending?.signal.aborted) {
        pending.signal = signal;
        return pending.promise;
      }
      const setup = {
        promise: bridge.ensureSshEnvironment(target, {
          issuePairingToken: true,
          ...(claimTunnel ? { claimTunnel } : {}),
        }),
        signal,
      };
      pendingSshSetups.set(key, setup);
      const forget = () => {
        if (pendingSshSetups.get(key) === setup) pendingSshSetups.delete(key);
      };
      void setup.promise.then((bootstrap) => {
        forget();
        if (setup.signal.aborted && bootstrap.tunnelClaim !== undefined) {
          return Effect.runPromise(releaseSshTunnelClaim(bridge, bootstrap.tunnelClaim));
        }
      }, forget);
      return setup.promise;
    },
    catch: sshPreparationError,
  });

export const provisionDesktopSshEnvironment = Effect.fn(
  "web.connectionPlatform.ssh.provisionDesktop",
)(function* (
  bridge: DesktopBridge,
  target: DesktopSshEnvironmentTarget,
  expectedEnvironmentId?: EnvironmentId,
  claimTunnel = false,
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const bootstrap = yield* restore(ensureDesktopSshEnvironment(bridge, target, claimTunnel));
      const claim = bootstrap.tunnelClaim;
      const provisioned = yield* restore(
        authenticateDesktopSshEnvironment(bridge, bootstrap, expectedEnvironmentId),
      ).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && claim !== undefined
            ? releaseSshTunnelClaim(bridge, claim)
            : Effect.void,
        ),
      );
      if (claim === undefined) return provisioned;
      return {
        ...provisioned,
        finishTunnelClaim: (retain: boolean) =>
          retain ? Effect.void : releaseSshTunnelClaim(bridge, claim),
      };
    }),
  );
});

const authenticateDesktopSshEnvironment = Effect.fn(
  "web.connectionPlatform.ssh.authenticateDesktop",
)(function* (
  bridge: DesktopBridge,
  bootstrap: DesktopSshEnvironmentBootstrap,
  expectedEnvironmentId: EnvironmentId | undefined,
) {
  const m = yield* Effect.promise(() => getMessages());
  const pairingToken = bootstrap.pairingToken;
  if (pairingToken === null) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: m(msg("The SSH environment did not issue a pairing credential.")),
    });
  }
  const descriptor = yield* Effect.tryPromise({
    try: () => bridge.fetchSshEnvironmentDescriptor(bootstrap.httpBaseUrl),
    catch: sshPreparationError,
  });
  if (expectedEnvironmentId !== undefined && descriptor.environmentId !== expectedEnvironmentId) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: m(
        msg`That host reaches ${{ label: descriptor.label }}, a different machine. Add it as its own environment instead.`,
      ),
    });
  }
  const access = yield* Effect.tryPromise({
    try: () => bridge.bootstrapSshBearerSession(bootstrap.httpBaseUrl, pairingToken),
    catch: sshPreparationError,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        // A reused remote server on another build can fail to decode the grant
        // the desktop's runner just minted, and answers 500 on every retry.
        if (error._tag === "ConnectionBlockedError" || !error.detail.includes("[ssh_http:500]")) {
          return yield* error;
        }
        const appVersion = yield* Effect.promise(() => readRunningAppVersion(bridge));
        if (descriptor.serverVersion === appVersion) return yield* error;
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: m(
            msg`${{ label: descriptor.label }} runs T3 Code ${{ serverVersion: descriptor.serverVersion }}, but this desktop is ${{ appVersion }}, and that server could not accept its pairing. Restart the T3 server on ${{ label: descriptor.label }} so it runs ${{ appVersion }}, then retry.`,
          ),
        });
      }),
    ),
  );
  return {
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    bootstrap,
    bearerToken: access.access_token,
  };
});

/** Reuses SSH pairing tokens with all standard scopes to avoid adding a session on each connection. */
export const prepareDesktopSshEnvironment = Effect.fn("web.connectionPlatform.ssh.prepareDesktop")(
  function* (
    bridge: DesktopBridge,
    input: {
      readonly target: DesktopSshEnvironmentTarget;
      readonly expectedEnvironmentId: EnvironmentId;
      readonly bearerToken?: string;
    },
  ) {
    const m = yield* Effect.promise(() => getMessages());
    const bearerToken = input.bearerToken;
    if (bearerToken !== undefined) {
      const bootstrap = yield* Effect.tryPromise({
        try: () => bridge.ensureSshEnvironment(input.target, { issuePairingToken: false }),
        catch: sshPreparationError,
      });
      // Check identity before sending saved credentials or pairing.
      const descriptor = yield* Effect.tryPromise({
        try: () => bridge.fetchSshEnvironmentDescriptor(bootstrap.httpBaseUrl),
        catch: sshPreparationError,
      });
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: m(
            msg`That host reaches ${{ label: descriptor.label }}, a different machine. Add it as its own environment instead.`,
          ),
        });
      }
      const session = yield* Effect.tryPromise({
        try: () => bridge.fetchSshSessionState(bootstrap.httpBaseUrl, bearerToken),
        catch: sshPreparationError,
      });
      // Stored grants never widen; re-pair tokens missing newer standard scopes.
      const granted = session.permissions ?? session.scopes ?? [];
      if (
        session.authenticated &&
        AuthStandardClientScopes.every((scope) => granted.includes(scope))
      ) {
        return { bootstrap, bearerToken };
      }
    }
    const provisioned = yield* provisionDesktopSshEnvironment(
      bridge,
      input.target,
      input.expectedEnvironmentId,
    );
    return { bootstrap: provisioned.bootstrap, bearerToken: provisioned.bearerToken };
  },
);

const ANALYTICS_DEVICE_ID_KEY = "t3code:analytics-device-id";

// Lives as long as this browser profile's site data. Storage can be blocked, which only drops the id.
const analyticsDevice = {
  enabled: () => {
    const tier = getClientTelemetryTier();
    return tier !== null && tier !== "off";
  },
  labs: getClientLabs,
  id: Effect.sync(
    Option.liftThrowable(() => {
      const existing = window.localStorage.getItem(ANALYTICS_DEVICE_ID_KEY);
      if (existing) return existing;
      const created = randomUUID();
      window.localStorage.setItem(ANALYTICS_DEVICE_ID_KEY, created);
      return created;
    }),
  ),
};

export const resolveDesktopPrimaryBearerToken = Effect.fn(
  "web.connectionPlatform.primaryAuth.bearerToken",
)(function* () {
  const token = yield* Effect.tryPromise({
    try: () => readDesktopPrimaryBearerToken(),
    catch: (cause) =>
      new ConnectionTransientError({
        reason: "remote-unavailable",
        ...translatableDetail(
          msg`Could not load the desktop primary credential: ${{ cause: String(cause) }}`,
        ),
      }),
  });
  return Option.fromNullishOr(token);
});

export const refreshDesktopPrimaryBearerToken = Effect.fn(
  "web.connectionPlatform.primaryAuth.refreshBearerToken",
)(function* (rejectedToken: string) {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (bridge === undefined) {
    return Option.none<string>();
  }
  const token = yield* Effect.tryPromise({
    try: () => bridge.getLocalEnvironmentBearerToken(rejectedToken),
    catch: (cause) =>
      new ConnectionTransientError({
        reason: "remote-unavailable",
        ...translatableDetail(
          msg`Could not load the desktop primary credential: ${{ cause: String(cause) }}`,
        ),
      }),
  });
  return Option.fromNullishOr(token);
});

const layerCapabilities = Layer.effectContext(
  Effect.sync(() => {
    const presentation = ClientCapabilities.ClientPresentation.of({
      metadata: currentClientMetadata(),
    });
    const cloudSession = ClientCapabilities.CloudSession.of({
      identity: Effect.sync(() =>
        Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
      ),
      clerkToken: Effect.gen(function* () {
        const m = yield* Effect.promise(() => getMessages());
        const session = appAtomRegistry.get(managedRelaySessionAtom);
        if (session === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: m(msg("Sign in to T3 Connect to connect this environment.")),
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
            detail: m(msg("The T3 Connect session is unavailable.")),
          });
        }
        return token;
      }),
    });
    const identity = ClientCapabilities.RelayDeviceIdentity.of({
      deviceId: Effect.succeedNone,
    });
    const primaryAuth = ClientCapabilities.PrimaryEnvironmentAuth.of({
      bearerToken: resolveDesktopPrimaryBearerToken(),
      refreshBearerToken: refreshDesktopPrimaryBearerToken,
    });
    const ssh = ClientCapabilities.SshEnvironmentGateway.of({
      provision: Effect.fn("web.connectionPlatform.ssh.provision")(
        function* (target, expectedEnvironmentId) {
          const m = yield* Effect.promise(() => getMessages());
          const bridge = window.desktopBridge;
          if (bridge === undefined) {
            return yield* new ConnectionBlockedError({
              reason: "unsupported",
              detail: m(msg("SSH environments are only available in the desktop app.")),
            });
          }
          return yield* provisionDesktopSshEnvironment(bridge, target, expectedEnvironmentId, true);
        },
      ),
      prepare: Effect.fn("web.connectionPlatform.ssh.prepare")(function* (input) {
        const m = yield* Effect.promise(() => getMessages());
        const bridge = window.desktopBridge;
        if (bridge === undefined) {
          return yield* new ConnectionBlockedError({
            reason: "unsupported",
            detail: m(msg("SSH environments are only available in the desktop app.")),
          });
        }
        return yield* prepareDesktopSshEnvironment(bridge, input);
      }),
      disconnect: Effect.fn("web.connectionPlatform.ssh.disconnect")(function* (target) {
        const m = yield* Effect.promise(() => getMessages());
        const bridge = window.desktopBridge;
        if (bridge === undefined) {
          return;
        }
        pendingSshSetups.delete(sshSetupKey(target, false));
        pendingSshSetups.delete(sshSetupKey(target, true));
        yield* Effect.tryPromise({
          try: () => bridge.disconnectSshEnvironment(target),
          catch: (cause) =>
            new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: m(msg`Could not disconnect the SSH environment: ${{ cause: String(cause) }}`),
            }),
        });
      }),
    });

    return Context.make(ClientCapabilities.CloudSession, cloudSession).pipe(
      Context.add(ClientCapabilities.AnalyticsDevice, analyticsDevice),
      Context.add(ClientCapabilities.PrimaryEnvironmentAuth, primaryAuth),
      Context.add(ClientCapabilities.RelayDeviceIdentity, identity),
      Context.add(ClientCapabilities.ClientPresentation, presentation),
      Context.add(ClientCapabilities.SshEnvironmentGateway, ssh),
    );
  }),
);

const seedCheckedDescriptor = Effect.fnUntraced(function* (
  httpBaseUrl: string,
  descriptor: ExecutionEnvironmentDescriptor,
  route: ConnectionRoute,
) {
  const remote = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  if (Option.isNone(remote)) return;
  yield* remote.value.rememberCheckedDescriptor(
    httpBaseUrl,
    Option.some(descriptor),
    routeKeepsItsHost(route),
  );
  const isSameOriginCookiePrimary =
    route.target._tag === "PrimaryConnectionTarget" && window.desktopBridge === undefined;
  if (httpBaseUrl.startsWith("https:") || isSameOriginCookiePrimary) {
    yield* remote.value.rememberVerifiedHttpsDescriptor({
      expectedEnvironmentId: descriptor.environmentId,
      httpBaseUrl,
      descriptor,
      ...(isSameOriginCookiePrimary ? { allowSameOriginCookiePrimary: true } : {}),
    });
  }
});

export const loadPrimaryConnectionRegistration = Effect.fn(
  "web.connectionPlatform.loadPrimaryConnectionRegistration",
)(function* (resolved: PrimaryEnvironmentTarget) {
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: resolved.target.httpBaseUrl,
  }).pipe(
    Effect.provide(PrimaryEnvironmentHttpLayer.layer),
    Effect.mapError(mapRemoteEnvironmentError),
  );
  const target = new PrimaryConnectionTarget({
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    httpBaseUrl: resolved.target.httpBaseUrl,
    wsBaseUrl: resolved.target.wsBaseUrl,
  });
  yield* seedCheckedDescriptor(resolved.target.httpBaseUrl, descriptor, {
    target,
    profile: Option.none(),
  });
  return new PrimaryConnectionRegistration({ target });
});

export const loadSecondaryConnectionRegistration = Effect.fn(
  "web.connectionPlatform.loadSecondaryConnectionRegistration",
)(function* (entry: DesktopEnvironmentBootstrap) {
  const m = yield* Effect.promise(() => getMessages());
  if (
    entry.httpBaseUrl === null ||
    entry.wsBaseUrl === null ||
    entry.bootstrapToken === undefined
  ) {
    return yield* new ConnectionTransientError({
      reason: "endpoint-unavailable",
      detail: m(msg`Desktop-local backend ${{ id: entry.id }} is not ready yet.`),
    });
  }
  const httpBaseUrl = entry.httpBaseUrl;
  const wsBaseUrl = entry.wsBaseUrl;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.mapError(mapRemoteEnvironmentError),
  );
  const issuedAtEpochMs = yield* Clock.currentTimeMillis;
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl,
    credential: entry.bootstrapToken,
    scopes: AuthStandardClientScopes,
    clientMetadata: currentClientMetadata(),
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  // Desktop operations need the pool backend id to reach the owning instance; RPC uses the environment id.
  const connectionId = desktopLocalConnectionId(entry.id);
  const label = entry.label || descriptor.label;
  const target = new BearerConnectionTarget({
    environmentId: descriptor.environmentId,
    label,
    connectionId,
  });
  const profile = new BearerConnectionProfile({
    connectionId,
    environmentId: descriptor.environmentId,
    label,
    httpBaseUrl,
    wsBaseUrl,
  });
  yield* seedCheckedDescriptor(httpBaseUrl, descriptor, {
    target,
    profile: Option.some(profile),
  });
  return {
    registration: new BearerConnectionRegistration({
      target,
      profile,
      credential: new BearerConnectionCredential({ token: access.access_token }),
    }),
    expiresAtEpochMs: secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, access.expires_in),
    refreshAtEpochMs: secondaryBearerRefreshAtEpochMs(issuedAtEpochMs, access.expires_in),
  };
});

// The bridge has no topology event. Cache registrations until bearer credentials near expiry.
const PLATFORM_POLL_INTERVAL = "3 seconds";
const SECONDARY_BEARER_REFRESH_SKEW_MS = 5_000;

function secondaryBearerExpiresAtEpochMs(
  issuedAtEpochMs: number,
  expiresInSeconds: number,
): number {
  return issuedAtEpochMs + Math.max(0, expiresInSeconds * 1_000);
}

function secondaryBearerRefreshAtEpochMs(
  issuedAtEpochMs: number,
  expiresInSeconds: number,
): number {
  return Math.max(
    issuedAtEpochMs,
    secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, expiresInSeconds) -
      SECONDARY_BEARER_REFRESH_SKEW_MS,
  );
}

interface CachedPlatformRegistration {
  readonly signature: string;
  readonly registration: PlatformConnectionRegistration;
  readonly expiresAtEpochMs?: number;
  readonly refreshAtEpochMs?: number;
  readonly bootstrapToken?: string;
}

export type PrimaryEnvironmentTargetRead =
  | {
      readonly _tag: "Success";
      readonly target: PrimaryEnvironmentTarget | null;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

function readPrimaryEnvironmentTargetResult(
  topologyRead: DesktopBootstrapsRead,
): PrimaryEnvironmentTargetRead {
  if (topologyRead._tag === "Failure") return topologyRead;
  try {
    return { _tag: "Success", target: readPrimaryEnvironmentTarget(topologyRead.primary) };
  } catch (cause) {
    return { _tag: "Failure", cause };
  }
}

function primaryRegistrationToRetainAfterTopologyRead(
  previous: ReadonlyMap<string, CachedPlatformRegistration>,
  topologyRead: PrimaryEnvironmentTargetRead,
): CachedPlatformRegistration | undefined {
  return topologyRead._tag === "Failure" ? previous.get(PRIMARY_LOCAL_ENVIRONMENT_ID) : undefined;
}

export function canReuseCachedPlatformRegistration(
  cached: CachedPlatformRegistration,
  signature: string,
  nowEpochMs: number,
): boolean {
  return (
    cached.signature === signature &&
    (cached.refreshAtEpochMs === undefined || nowEpochMs < cached.refreshAtEpochMs)
  );
}

export function canRetainCachedPlatformRegistrationAfterRefreshFailure(
  cached: CachedPlatformRegistration,
  signature: string,
  nowEpochMs: number,
): boolean {
  return (
    cached.signature === signature &&
    cached.expiresAtEpochMs !== undefined &&
    nowEpochMs < cached.expiresAtEpochMs
  );
}

const REJECTED_BOOTSTRAP_RETRY_INITIAL_MS = 60_000;
const REJECTED_BOOTSTRAP_RETRY_MAX_MS = 30 * 60_000;

export interface RejectedSecondaryBootstrap {
  readonly signature: string;
  readonly retryAtEpochMs: number;
  readonly delayMs: number;
}

/** Retry with backoff: a backend can restart on the same port with a fresh grant and no topology change. */
export function isRejectedSecondaryBootstrap(
  rejected: RejectedSecondaryBootstrap | undefined,
  signature: string,
  nowEpochMs: number,
): rejected is RejectedSecondaryBootstrap {
  return (
    rejected !== undefined &&
    rejected.signature === signature &&
    nowEpochMs < rejected.retryAtEpochMs
  );
}

export function nextRejectedSecondaryBootstrap(
  previous: RejectedSecondaryBootstrap | undefined,
  signature: string,
  nowEpochMs: number,
): RejectedSecondaryBootstrap {
  const delayMs =
    previous?.signature === signature
      ? Math.min(previous.delayMs * 2, REJECTED_BOOTSTRAP_RETRY_MAX_MS)
      : REJECTED_BOOTSTRAP_RETRY_INITIAL_MS;
  return { signature, retryAtEpochMs: nowEpochMs + delayMs, delayMs };
}

function isRejectedBootstrapCredentialError(error: ConnectionAttemptError): boolean {
  return error._tag === "ConnectionBlockedError" && error.reason === "authentication";
}

export function secondaryRegistrationsToRetainAfterTopologyRead(
  previous: ReadonlyMap<string, CachedPlatformRegistration>,
  topologyRead: DesktopBootstrapsRead,
  nowEpochMs: number,
): ReadonlyMap<string, CachedPlatformRegistration> {
  if (topologyRead._tag === "Success") {
    return new Map();
  }
  return new Map(
    [...previous].filter(
      ([, cached]) => cached.expiresAtEpochMs !== undefined && nowEpochMs < cached.expiresAtEpochMs,
    ),
  );
}

const layerPlatformConnectionSource = Layer.effect(
  PlatformConnectionSource.PlatformConnectionSource,
  Effect.gen(function* () {
    if (isHostedStaticApp() || isLocalEnvironmentDisabled()) {
      return PlatformConnectionSource.PlatformConnectionSource.of({
        registrations: Stream.empty,
      });
    }
    const cacheRef = yield* Ref.make(new Map<string, CachedPlatformRegistration>());
    const rejectedRef = yield* Ref.make(new Map<string, RejectedSecondaryBootstrap>());

    const buildPlatformRegistrations = Effect.gen(function* () {
      const previous = yield* Ref.get(cacheRef);
      const nowEpochMs = yield* Clock.currentTimeMillis;
      const next = new Map<string, CachedPlatformRegistration>();
      const registrations: Array<PlatformConnectionRegistration> = [];

      const topologyRead = readDesktopBootstrapsResult();
      const primaryTopologyRead = readPrimaryEnvironmentTargetResult(topologyRead);
      const retainedPrimary = primaryRegistrationToRetainAfterTopologyRead(
        previous,
        primaryTopologyRead,
      );
      if (retainedPrimary !== undefined) {
        next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, retainedPrimary);
        registrations.push(retainedPrimary.registration);
      }

      if (primaryTopologyRead._tag === "Failure") {
        yield* Effect.logWarning("Could not read the primary environment topology.", {
          cause: primaryTopologyRead.cause,
        });
      } else if (primaryTopologyRead.target !== null) {
        const primaryTarget = primaryTopologyRead.target;
        const signature = `primary|${primaryTarget.target.httpBaseUrl}|${primaryTarget.target.wsBaseUrl}`;
        const cached = previous.get(PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (
          cached !== undefined &&
          canReuseCachedPlatformRegistration(cached, signature, nowEpochMs)
        ) {
          next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, cached);
          registrations.push(cached.registration);
        } else {
          const built = yield* loadPrimaryConnectionRegistration(primaryTarget).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Could not discover the primary environment.", { error }),
            ),
            Effect.option,
          );
          if (Option.isSome(built)) {
            const cacheEntry = { signature, registration: built.value };
            next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, cacheEntry);
            registrations.push(built.value);
          }
        }
      }

      for (const [id, cached] of secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        topologyRead,
        nowEpochMs,
      )) {
        next.set(id, cached);
        registrations.push(cached.registration);
      }

      if (topologyRead._tag === "Failure") {
        yield* Effect.logWarning("Could not read the desktop-local backend topology.", {
          cause: topologyRead.cause,
        });
      } else {
        const rejected = yield* Ref.get(rejectedRef);
        const nextRejected = new Map<string, RejectedSecondaryBootstrap>();
        for (const bootstrap of topologyRead.secondaries) {
          // Token rotation only controls exchange retries; dropping endpoint bearers also clears drafts.
          const endpointSignature = `${bootstrap.httpBaseUrl}|${bootstrap.wsBaseUrl}`;
          const signature = `${endpointSignature}|${bootstrap.bootstrapToken ?? ""}`;
          const cached = previous.get(bootstrap.id);
          // Rotation may mean a restart; retain the old bearer if the new exchange fails.
          if (
            cached !== undefined &&
            cached.bootstrapToken === bootstrap.bootstrapToken &&
            canReuseCachedPlatformRegistration(cached, endpointSignature, nowEpochMs)
          ) {
            next.set(bootstrap.id, cached);
            registrations.push(cached.registration);
            continue;
          }
          const previouslyRejected = rejected.get(bootstrap.id);
          if (isRejectedSecondaryBootstrap(previouslyRejected, signature, nowEpochMs)) {
            nextRejected.set(bootstrap.id, previouslyRejected);
            if (
              cached !== undefined &&
              canRetainCachedPlatformRegistrationAfterRefreshFailure(
                cached,
                endpointSignature,
                nowEpochMs,
              )
            ) {
              next.set(bootstrap.id, cached);
              registrations.push(cached.registration);
            }
            continue;
          }
          const built = yield* loadSecondaryConnectionRegistration(bootstrap).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Could not connect a desktop-local backend.", {
                id: bootstrap.id,
                error,
              }),
            ),
            Effect.tapError((error) =>
              isRejectedBootstrapCredentialError(error)
                ? // Start backoff at rejection; this poll can outlast the first delay.
                  Clock.currentTimeMillis.pipe(
                    Effect.map((rejectedAtEpochMs) =>
                      nextRejected.set(
                        bootstrap.id,
                        nextRejectedSecondaryBootstrap(
                          previouslyRejected,
                          signature,
                          rejectedAtEpochMs,
                        ),
                      ),
                    ),
                  )
                : Effect.void,
            ),
            Effect.option,
          );
          if (Option.isSome(built)) {
            const cacheEntry = {
              signature: endpointSignature,
              ...(bootstrap.bootstrapToken === undefined
                ? {}
                : { bootstrapToken: bootstrap.bootstrapToken }),
              ...built.value,
            };
            next.set(bootstrap.id, cacheEntry);
            registrations.push(built.value.registration);
          } else if (
            cached !== undefined &&
            canRetainCachedPlatformRegistrationAfterRefreshFailure(
              cached,
              endpointSignature,
              nowEpochMs,
            )
          ) {
            next.set(bootstrap.id, cached);
            registrations.push(cached.registration);
          }
        }
        yield* Ref.set(rejectedRef, nextRejected);
      }

      yield* Ref.set(cacheRef, next);
      return registrations as ReadonlyArray<PlatformConnectionRegistration>;
    }).pipe(Effect.provide(FetchHttpClient.layer));

    return PlatformConnectionSource.PlatformConnectionSource.of({
      registrations: Stream.tick(PLATFORM_POLL_INTERVAL).pipe(
        Stream.mapEffect(() => buildPlatformRegistrations),
      ),
    });
  }),
);

const layerEnvironmentOwnedDataCleanup = Layer.succeed(
  Persistence.EnvironmentOwnedDataCleanup,
  Persistence.EnvironmentOwnedDataCleanup.of({
    clear: Effect.fn("Persistence.EnvironmentOwnedDataCleanup.clear")(function (environmentId) {
      return Effect.sync(() => {
        clearComposerDraftsEnvironment(environmentId);
        clearIssueCommentDraftsEnvironment(appAtomRegistry, environmentId);
      }).pipe(
        Effect.andThen(
          Effect.ignore(browserThreadTriageOutboxStore.clearEnvironment(environmentId)),
        ),
      );
    }),
  }),
);

type ConnectionPlatformLayerSource =
  | typeof ConnectionStorage.layer
  | typeof layerConnectivity
  | typeof layerWakeups
  | typeof layerCapabilities
  | typeof layerPlatformConnectionSource
  | typeof layerEnvironmentOwnedDataCleanup;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  ConnectionStorage.layer,
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  layerEnvironmentOwnedDataCleanup,
);
