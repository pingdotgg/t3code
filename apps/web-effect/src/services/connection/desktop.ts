import { ipcErrorMessage } from "@t3tools/shared/ipcError";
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
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { asText } from "../../i18n/messages.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import { currentClientMetadata } from "./clientMetadata.ts";
import { runningAppVersionOf } from "../DesktopHost.ts";

/** apps/web's connection/desktopLocal.ts, platform.ts and environments/primary: the Electron half. */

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

/** The desktop-issued bearer for its own backend, fetched once; a failed fetch is retried. */
export const makePrimaryEnvironmentAuth = Effect.fn("DesktopConnection.makePrimaryAuth")(function* (
  bridge: Pick<DesktopBridge, "getLocalEnvironmentBearerToken">,
) {
  const token = yield* Ref.make(Option.none<string>());
  // Concurrent first reads share one fetch.
  const fetching = yield* Semaphore.make(1);
  const fetchToken = Effect.tryPromise({
    try: () => bridge.getLocalEnvironmentBearerToken(),
    catch: (cause) =>
      new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: asText(
          msg`Could not load the desktop primary credential: ${{ cause: ipcErrorMessage(cause) }}`,
        ),
      }),
  }).pipe(Effect.tap((value) => Ref.set(token, Option.some(value))));
  return ClientCapabilities.PrimaryEnvironmentAuth.of({
    bearerToken: Ref.get(token).pipe(
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            fetching.withPermits(1)(
              Effect.flatMap(
                Ref.get(token),
                Option.match({ onSome: Effect.succeed, onNone: () => fetchToken }),
              ),
            ),
        }),
      ),
      Effect.asSome,
    ),
  });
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
  const message = ipcErrorMessage(cause);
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
// waiter's unfinished setup; one nobody adopts gives back its tunnel claim.
interface PendingSshSetup {
  readonly done: Deferred.Deferred<
    DesktopSshEnvironmentBootstrap,
    ReturnType<typeof sshPreparationError>
  >;
  waiting: boolean;
}

/** The bridge calls SSH environments make. */
type SshBridge = Pick<
  DesktopBridge,
  | "ensureSshEnvironment"
  | "releaseSshTunnelClaim"
  | "disconnectSshEnvironment"
  | "fetchSshEnvironmentDescriptor"
  | "bootstrapSshBearerSession"
  | "fetchSshSessionState"
> &
  Partial<Pick<DesktopBridge, "getUpdateState">>;

interface SshSetups {
  readonly pending: Map<string, PendingSshSetup>;
  readonly settling: FiberSet.FiberSet<void, never>;
}

const sshSetupKey = (target: DesktopSshEnvironmentTarget, claimTunnel: boolean) =>
  `${claimTunnel}:${sshTargetKey(target)}`;

const releaseSshTunnelClaim = (bridge: SshBridge, claim: string) =>
  Effect.tryPromise({
    try: () => bridge.releaseSshTunnelClaim(claim),
    catch: sshPreparationError,
  }).pipe(Effect.ignore({ log: "Warn" }));

const startSshSetup = Effect.fnUntraced(function* (
  bridge: SshBridge,
  setups: SshSetups,
  key: string,
  target: DesktopSshEnvironmentTarget,
  claimTunnel: boolean,
) {
  const setup: PendingSshSetup = {
    done: yield* Deferred.make<
      DesktopSshEnvironmentBootstrap,
      ReturnType<typeof sshPreparationError>
    >(),
    waiting: true,
  };
  setups.pending.set(key, setup);
  yield* FiberSet.run(
    setups.settling,
    Effect.tryPromise({
      try: () =>
        bridge.ensureSshEnvironment(target, {
          issuePairingToken: true,
          ...(claimTunnel ? { claimTunnel } : {}),
        }),
      catch: sshPreparationError,
    }).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Deferred.done(setup.done, exit).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (setups.pending.get(key) === setup) setups.pending.delete(key);
            }),
          ),
          Effect.andThen(
            Exit.isSuccess(exit) && !setup.waiting && exit.value.tunnelClaim !== undefined
              ? releaseSshTunnelClaim(bridge, exit.value.tunnelClaim)
              : Effect.void,
          ),
        ),
      ),
    ),
  );
  return setup;
});

const ensureSshEnvironment = (
  bridge: SshBridge,
  setups: SshSetups,
  target: DesktopSshEnvironmentTarget,
  claimTunnel: boolean,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const key = sshSetupKey(target, claimTunnel);
      const pending = setups.pending.get(key);
      const setup =
        pending !== undefined && !pending.waiting
          ? pending
          : yield* startSshSetup(bridge, setups, key, target, claimTunnel);
      setup.waiting = true;
      return yield* restore(Deferred.await(setup.done)).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            setup.waiting = false;
          }),
        ),
      );
    }),
  );

const authenticateSshEnvironment = Effect.fn("DesktopConnection.authenticateSsh")(function* (
  bridge: SshBridge,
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
    catch: sshPreparationError,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        // A reused remote server on another build can fail to decode the grant the desktop's
        // runner just minted, and answers 500 on every retry.
        if (error._tag === "ConnectionBlockedError" || !error.detail.includes("[ssh_http:500]")) {
          return yield* error;
        }
        const appVersion = runningAppVersionOf(
          yield* Effect.tryPromise({
            try: async () => bridge.getUpdateState?.(),
            catch: (cause) => new DesktopBridgeError({ operation: "read the update state", cause }),
          }).pipe(Effect.orElseSucceed(() => undefined)),
        );
        if (descriptor.serverVersion === appVersion) return yield* error;
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: asText(
            msg`${{ label: descriptor.label }} runs T3 Code ${{ serverVersion: descriptor.serverVersion }}, but this desktop is ${{ appVersion: appVersion ?? "" }}, and that server could not accept its pairing. Restart the T3 server on ${{ label: descriptor.label }} so it runs ${{ appVersion: appVersion ?? "" }}, then retry.`,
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

const provisionSshEnvironment = Effect.fn("DesktopConnection.provisionSsh")(function* (
  bridge: SshBridge,
  setups: SshSetups,
  target: DesktopSshEnvironmentTarget,
  expectedEnvironmentId: EnvironmentId | undefined,
  claimTunnel: boolean,
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const bootstrap = yield* restore(ensureSshEnvironment(bridge, setups, target, claimTunnel));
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
  bridge: SshBridge,
  setups: SshSetups,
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
    setups,
    input.target,
    input.expectedEnvironmentId,
    false,
  );
  return { bootstrap: provisioned.bootstrap, bearerToken: provisioned.bearerToken };
});

/** SSH environments through the desktop; setups left behind settle in the caller's scope. */
export const makeSshEnvironmentGateway = Effect.fn("DesktopConnection.makeSshGateway")(function* (
  bridge: SshBridge,
) {
  const setups: SshSetups = { pending: new Map(), settling: yield* FiberSet.make<void, never>() };
  return ClientCapabilities.SshEnvironmentGateway.of({
    provision: Effect.fn("SshEnvironmentGateway.provision")(
      function* (target, expectedEnvironmentId) {
        return yield* provisionSshEnvironment(bridge, setups, target, expectedEnvironmentId, true);
      },
    ),
    prepare: Effect.fn("SshEnvironmentGateway.prepare")(function* (input) {
      return yield* prepareSshEnvironment(bridge, setups, input);
    }),
    disconnect: Effect.fn("DesktopConnection.disconnectSsh")(function* (target) {
      setups.pending.delete(sshSetupKey(target, false));
      setups.pending.delete(sshSetupKey(target, true));
      yield* Effect.tryPromise({
        try: () => bridge.disconnectSshEnvironment(target),
        catch: (cause) =>
          new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: asText(
              msg`Could not disconnect the SSH environment: ${{ cause: ipcErrorMessage(cause) }}`,
            ),
          }),
      });
    }),
  });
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
