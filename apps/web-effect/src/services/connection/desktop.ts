import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
  mapRemoteEnvironmentError,
  type PlatformConnectionRegistration,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  sshTargetKey,
} from "@t3tools/client-runtime/connection";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import {
  AuthStandardClientScopes,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { asText } from "../../i18n/messages.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import { currentClientMetadata } from "./clientMetadata.ts";

/** apps/web's connection/desktopLocal.ts, platform.ts and environments/primary: the Electron half. */

const APP_VERSION = import.meta.env.APP_VERSION as string | undefined;

/** A desktop bridge call that threw or rejected. */
export class DesktopBridgeError extends Schema.TaggedError<DesktopBridgeError>()(
  "DesktopBridgeError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The desktop bridge call ${this.operation} failed.`;
  }
}

const bridgeError = (operation: string) => (cause: unknown) =>
  new DesktopBridgeError({ operation, cause });

/** False only in Electron with "Use this computer" switched off; then nothing local registers. */
export const isLocalEnvironmentEnabled = (bridge: DesktopBridge) =>
  bridge.getLocalEnvironmentEnabled() !== false;

let primaryBearerToken: Promise<string> | null = null;

/** The desktop-issued bearer for its own backend, fetched once; a failed fetch is retried. */
export const primaryEnvironmentAuth = (bridge: DesktopBridge) =>
  ClientCapabilities.PrimaryEnvironmentAuth.of({
    bearerToken: Effect.tryPromise({
      try: () => {
        primaryBearerToken ??= bridge.getLocalEnvironmentBearerToken().catch((error) => {
          primaryBearerToken = null;
          throw error;
        });
        return primaryBearerToken;
      },
      catch: (cause) =>
        new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: asText(
            msg`Could not load the desktop primary credential: ${{ cause: String(cause) }}`,
          ),
        }),
    }).pipe(Effect.asSome),
  });

/** The environment recorded in this app's T3 home (its own machine's background service). */
export const hostEnvironmentId = (bridge: DesktopBridge) =>
  Effect.tryPromise({
    try: () => bridge.getHostEnvironmentId?.() ?? Promise.resolve(null),
    catch: bridgeError("getHostEnvironmentId"),
  }).pipe(
    Effect.map((id) => (id === null ? Option.none() : Option.some(EnvironmentId.make(id)))),
    Effect.orElseSucceed(() => Option.none<EnvironmentId>()),
  );

function sshPreparationError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.toLowerCase().includes("cancel")) {
    return new ConnectionBlockedError({ reason: "authentication", detail: message });
  }
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: asText(msg`Could not prepare the SSH environment: ${{ message }}`),
  });
}

const differentMachine = (label: string) =>
  new ConnectionBlockedError({
    reason: "configuration",
    detail: asText(
      msg`That host reaches ${{ label }}, a different machine. Add it as its own environment instead.`,
    ),
  });

// IPC keeps running after its waiter is interrupted. A retry can adopt only that interrupted
// waiter's unfinished setup.
const pendingSshSetups = new Map<
  string,
  { readonly promise: Promise<DesktopSshEnvironmentBootstrap>; signal: AbortSignal }
>();

const sshSetupKey = (target: DesktopSshEnvironmentTarget, claimTunnel: boolean) =>
  `${claimTunnel}:${sshTargetKey(target)}`;

const releaseSshTunnelClaim = (bridge: DesktopBridge, claim: string) =>
  Effect.tryPromise({
    try: () => bridge.releaseSshTunnelClaim(claim),
    catch: sshPreparationError,
  }).pipe(Effect.ignore({ log: "Warn" }));

const ensureSshEnvironment = (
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

const authenticateSshEnvironment = Effect.fn("DesktopConnection.authenticateSsh")(function* (
  bridge: DesktopBridge,
  bootstrap: DesktopSshEnvironmentBootstrap,
  expectedEnvironmentId: EnvironmentId | undefined,
) {
  const pairingToken = bootstrap.pairingToken;
  if (pairingToken === null) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: msg("The SSH environment did not issue a pairing credential."),
    });
  }
  const descriptor = yield* Effect.tryPromise({
    try: () => bridge.fetchSshEnvironmentDescriptor(bootstrap.httpBaseUrl),
    catch: sshPreparationError,
  });
  if (expectedEnvironmentId !== undefined && descriptor.environmentId !== expectedEnvironmentId) {
    return yield* differentMachine(descriptor.label);
  }
  const access = yield* Effect.tryPromise({
    try: () => bridge.bootstrapSshBearerSession(bootstrap.httpBaseUrl, pairingToken),
    catch: (cause) => {
      const error = sshPreparationError(cause);
      // A reused remote server on another build can fail to decode the grant the desktop's
      // runner just minted, and answers 500 on every retry.
      if (
        error._tag === "ConnectionBlockedError" ||
        descriptor.serverVersion === APP_VERSION ||
        !error.detail.includes("[ssh_http:500]")
      ) {
        return error;
      }
      return new ConnectionBlockedError({
        reason: "configuration",
        detail: asText(
          msg`${{ label: descriptor.label }} runs T3 Code ${{ serverVersion: descriptor.serverVersion }}, but this desktop is ${{ appVersion: APP_VERSION ?? "" }}, and that server could not accept its pairing. Restart the T3 server on ${{ label: descriptor.label }} so it runs ${{ appVersion: APP_VERSION ?? "" }}, then retry.`,
        ),
      });
    },
  });
  return {
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    bootstrap,
    bearerToken: access.access_token,
  };
});

const provisionSshEnvironment = Effect.fn("DesktopConnection.provisionSsh")(function* (
  bridge: DesktopBridge,
  target: DesktopSshEnvironmentTarget,
  expectedEnvironmentId: EnvironmentId | undefined,
  claimTunnel: boolean,
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const bootstrap = yield* restore(ensureSshEnvironment(bridge, target, claimTunnel));
      const claim = bootstrap.tunnelClaim;
      const provisioned = yield* restore(
        authenticateSshEnvironment(bridge, bootstrap, expectedEnvironmentId),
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

/** Reuses a saved token while it still holds every standard scope, so a reconnect adds no session. */
const prepareSshEnvironment = Effect.fn("DesktopConnection.prepareSsh")(function* (
  bridge: DesktopBridge,
  input: {
    readonly target: DesktopSshEnvironmentTarget;
    readonly expectedEnvironmentId: EnvironmentId;
    readonly bearerToken?: string;
  },
) {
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
      return yield* differentMachine(descriptor.label);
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
  const provisioned = yield* provisionSshEnvironment(
    bridge,
    input.target,
    input.expectedEnvironmentId,
    false,
  );
  return { bootstrap: provisioned.bootstrap, bearerToken: provisioned.bearerToken };
});

export const sshEnvironmentGateway = (bridge: DesktopBridge) =>
  ClientCapabilities.SshEnvironmentGateway.of({
    provision: Effect.fn("SshEnvironmentGateway.provision")(
      function* (target, expectedEnvironmentId) {
        return yield* provisionSshEnvironment(bridge, target, expectedEnvironmentId, true);
      },
    ),
    prepare: Effect.fn("SshEnvironmentGateway.prepare")(function* (input) {
      return yield* prepareSshEnvironment(bridge, input);
    }),
    disconnect: Effect.fn("DesktopConnection.disconnectSsh")(function* (target) {
      pendingSshSetups.delete(sshSetupKey(target, false));
      pendingSshSetups.delete(sshSetupKey(target, true));
      yield* Effect.tryPromise({
        try: () => bridge.disconnectSshEnvironment(target),
        catch: (cause) =>
          new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: asText(
              msg`Could not disconnect the SSH environment: ${{ cause: String(cause) }}`,
            ),
          }),
      });
    }),
  });

/** Desktop operations reach a pool backend by this id; RPC uses the environment id. */
export const desktopLocalConnectionId = (backendId: string) => `local:${backendId}`;

interface CachedRegistration {
  readonly signature: string;
  readonly registration: PlatformConnectionRegistration;
  readonly expiresAtEpochMs?: number;
  readonly refreshAtEpochMs?: number;
  readonly bootstrapToken?: string;
}

const canReuse = (cached: CachedRegistration, signature: string, now: number) =>
  cached.signature === signature &&
  (cached.refreshAtEpochMs === undefined || now < cached.refreshAtEpochMs);

const canRetainAfterFailure = (cached: CachedRegistration, signature: string, now: number) =>
  cached.signature === signature &&
  cached.expiresAtEpochMs !== undefined &&
  now < cached.expiresAtEpochMs;

const REJECTED_BOOTSTRAP_RETRY_INITIAL_MS = 60_000;
const REJECTED_BOOTSTRAP_RETRY_MAX_MS = 30 * 60_000;

export interface RejectedBootstrap {
  readonly signature: string;
  readonly retryAtEpochMs: number;
  readonly delayMs: number;
}

/** Backs off a refused grant: a backend can restart on the same port with a fresh one. */
export function nextRejectedBootstrap(
  previous: RejectedBootstrap | undefined,
  signature: string,
  nowEpochMs: number,
): RejectedBootstrap {
  const delayMs =
    previous?.signature === signature
      ? Math.min(previous.delayMs * 2, REJECTED_BOOTSTRAP_RETRY_MAX_MS)
      : REJECTED_BOOTSTRAP_RETRY_INITIAL_MS;
  return { signature, retryAtEpochMs: nowEpochMs + delayMs, delayMs };
}

const isRejectedCredential = (error: ConnectionAttemptError) =>
  error._tag === "ConnectionBlockedError" && error.reason === "authentication";

const BEARER_REFRESH_SKEW_MS = 5_000;

const primaryTargetOf = (entry: DesktopEnvironmentBootstrap | undefined) =>
  entry === undefined || entry.httpBaseUrl === null || entry.wsBaseUrl === null
    ? null
    : {
        httpBaseUrl: new URL(entry.httpBaseUrl).toString(),
        wsBaseUrl: new URL(entry.wsBaseUrl).toString(),
      };

const loadPrimary = Effect.fn("DesktopConnection.loadPrimary")(function* (target: {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}) {
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  return new PrimaryConnectionRegistration({
    target: new PrimaryConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    }),
  });
});

const loadSecondary = Effect.fn("DesktopConnection.loadSecondary")(function* (
  entry: DesktopEnvironmentBootstrap,
) {
  if (
    entry.httpBaseUrl === null ||
    entry.wsBaseUrl === null ||
    entry.bootstrapToken === undefined
  ) {
    return yield* new ConnectionTransientError({
      reason: "endpoint-unavailable",
      detail: asText(msg`Desktop-local backend ${{ id: entry.id }} is not ready yet.`),
    });
  }
  const httpBaseUrl = entry.httpBaseUrl;
  const wsBaseUrl = entry.wsBaseUrl;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.mapError(mapRemoteEnvironmentError),
  );
  const issuedAt = yield* Clock.currentTimeMillis;
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl,
    credential: entry.bootstrapToken,
    scopes: AuthStandardClientScopes,
    clientMetadata: currentClientMetadata(),
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  const connectionId = desktopLocalConnectionId(entry.id);
  const label = entry.label || descriptor.label;
  const expiresAtEpochMs = issuedAt + Math.max(0, access.expires_in * 1_000);
  return {
    registration: new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: descriptor.environmentId,
        label,
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: descriptor.environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl,
      }),
      credential: new BearerConnectionCredential({ token: access.access_token }),
    }),
    expiresAtEpochMs,
    refreshAtEpochMs: Math.max(issuedAt, expiresAtEpochMs - BEARER_REFRESH_SKEW_MS),
  };
});

// The bridge has no topology event. Registrations stay cached until a bearer nears expiry.
const POLL_INTERVAL = "3 seconds";

/**
 * The desktop's own backends: the primary from its bootstrap, and each secondary (WSL and other
 * pool backends) exchanged for a bearer that is refreshed before it expires.
 */
export const makeConnectionSource = Effect.fn("DesktopConnection.makeSource")(function* (
  bridge: DesktopBridge,
) {
  if (!isLocalEnvironmentEnabled(bridge)) {
    return PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const cacheRef = yield* Ref.make(new Map<string, CachedRegistration>());
  const rejectedRef = yield* Ref.make(new Map<string, RejectedBootstrap>());

  const build = Effect.gen(function* () {
    const previous = yield* Ref.get(cacheRef);
    const now = yield* Clock.currentTimeMillis;
    const next = new Map<string, CachedRegistration>();
    const keep = (id: string, cached: CachedRegistration) => next.set(id, cached);

    const topology = yield* Effect.try({
      try: () => bridge.getLocalEnvironmentBootstraps(),
      catch: bridgeError("getLocalEnvironmentBootstraps"),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read the desktop backend topology.", { cause }),
      ),
      Effect.option,
    );
    if (Option.isNone(topology)) {
      // A failed read keeps the primary and every bearer that has not expired.
      for (const [id, cached] of previous) {
        if (
          id === PRIMARY_LOCAL_ENVIRONMENT_ID ||
          (cached.expiresAtEpochMs !== undefined && now < cached.expiresAtEpochMs)
        ) {
          keep(id, cached);
        }
      }
      yield* Ref.set(cacheRef, next);
      return [...next.values()].map((cached) => cached.registration);
    }

    const primaryTarget = primaryTargetOf(
      topology.value.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID),
    );
    if (primaryTarget !== null) {
      const signature = `primary|${primaryTarget.httpBaseUrl}|${primaryTarget.wsBaseUrl}`;
      const cached = previous.get(PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (cached !== undefined && canReuse(cached, signature, now)) {
        keep(PRIMARY_LOCAL_ENVIRONMENT_ID, cached);
      } else {
        const built = yield* loadPrimary(primaryTarget).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Could not discover the primary environment.", { error }),
          ),
          Effect.option,
        );
        if (Option.isSome(built)) {
          keep(PRIMARY_LOCAL_ENVIRONMENT_ID, { signature, registration: built.value });
        }
      }
    }

    const rejected = yield* Ref.get(rejectedRef);
    const nextRejected = new Map<string, RejectedBootstrap>();
    for (const bootstrap of topology.value) {
      if (bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID) continue;
      // Token rotation only controls exchange retries; dropping endpoint bearers also clears drafts.
      const endpoint = `${bootstrap.httpBaseUrl}|${bootstrap.wsBaseUrl}`;
      const signature = `${endpoint}|${bootstrap.bootstrapToken ?? ""}`;
      const cached = previous.get(bootstrap.id);
      if (
        cached !== undefined &&
        cached.bootstrapToken === bootstrap.bootstrapToken &&
        canReuse(cached, endpoint, now)
      ) {
        keep(bootstrap.id, cached);
        continue;
      }
      const wasRejected = rejected.get(bootstrap.id);
      if (
        wasRejected !== undefined &&
        wasRejected.signature === signature &&
        now < wasRejected.retryAtEpochMs
      ) {
        nextRejected.set(bootstrap.id, wasRejected);
        if (cached !== undefined && canRetainAfterFailure(cached, endpoint, now)) {
          keep(bootstrap.id, cached);
        }
        continue;
      }
      const built = yield* loadSecondary(bootstrap).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not connect a desktop-local backend.", {
            id: bootstrap.id,
            error,
          }),
        ),
        Effect.tapError((error) =>
          isRejectedCredential(error)
            ? // Backoff starts at rejection; this poll can outlast the first delay.
              Effect.map(Clock.currentTimeMillis, (rejectedAt) =>
                nextRejected.set(
                  bootstrap.id,
                  nextRejectedBootstrap(wasRejected, signature, rejectedAt),
                ),
              )
            : Effect.void,
        ),
        Effect.option,
      );
      if (Option.isSome(built)) {
        keep(bootstrap.id, {
          signature: endpoint,
          ...(bootstrap.bootstrapToken === undefined
            ? {}
            : { bootstrapToken: bootstrap.bootstrapToken }),
          ...built.value,
        });
      } else if (cached !== undefined && canRetainAfterFailure(cached, endpoint, now)) {
        // A rotated token may mean a restart; the old bearer serves until the exchange succeeds.
        keep(bootstrap.id, cached);
      }
    }
    yield* Ref.set(rejectedRef, nextRejected);
    yield* Ref.set(cacheRef, next);
    return [...next.values()].map((cached) => cached.registration);
  }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

  return PlatformConnectionSource.PlatformConnectionSource.of({
    registrations: Stream.tick(POLL_INTERVAL).pipe(Stream.mapEffect(() => build)),
  });
});
