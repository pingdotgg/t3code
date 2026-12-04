import {
  type EnvironmentCloudLinkStateResult,
  SpacetimeLinkUnavailableError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SpacetimeRelay from "../relay/SpacetimeRelay.ts";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { LINKED_ACCOUNT_SECRET, spacetimeUrlConfig } from "./config.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import { desktopUpdateRestartPending, pendingUpdateHandoffExists } from "./updateHandoff.ts";

// Named for the CLI, which wrote it first; the web toggle shares it.
export const REMOTE_ACCESS_SECRET = "cloud-cli-desired-link";
// The connector cloudflared last ran, as `<tunnel name>\n<token>`. A restart
// while Spacetime is unreachable runs it again: the module keeps an offline
// environment's tunnel for ten minutes, and across update restarts.
export const SAVED_CONNECTOR_SECRET = "cloud-remote-access-connector";
const ENABLED_BYTES = new TextEncoder().encode("managed");
// A connector that could not start is tried again after 1s, doubling to 30s.
const START_RETRY_BASE_MS = 1_000;
const START_RETRY_MAX_MS = 30_000;
// A fresh tunnel's token can be rejected briefly while Cloudflare propagates
// it, so a dead-looking tunnel is replaced at most this often. Each replacement
// that does not connect doubles the wait, so a host that can't reach Cloudflare
// at all doesn't churn tunnels.
const TUNNEL_RECOVERY_COOLDOWN_BASE_MS = 2 * 60_000;
const TUNNEL_RECOVERY_COOLDOWN_MAX_MS = 30 * 60_000;

// Legacy "publish_only" intents linked the environment only to publish agent
// activity, so they never turn into a managed tunnel the user did not ask for.
export const readRemoteAccessDesired = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const value = yield* secrets.get(REMOTE_ACCESS_SECRET);
  return Option.isSome(value) && new TextDecoder().decode(value.value) !== "publish_only";
});

export const setRemoteAccessDesired = Effect.fn("cloud.remote_access.set_desired")(function* (
  enabled: boolean,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* enabled
    ? secrets.set(REMOTE_ACCESS_SECRET, ENABLED_BYTES)
    : secrets.remove(REMOTE_ACCESS_SECRET);
});

// cloudflared runs beside the server, so the tunnel reaches it only on a
// loopback address.
const TUNNEL_ORIGIN_UNREACHABLE =
  "Remote access needs the server to listen on a loopback address (127.0.0.1, ::1, or localhost) or all interfaces.";
/** Where cloudflared reaches the server on this machine, or null when it can't. */
export const tunnelOriginHost = (host: string | undefined) => {
  if (!host || isWildcardHost(host)) return "127.0.0.1";
  const bare = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
  return bare === "127.0.0.1" || bare === "::1" || bare === "localhost" ? bare : null;
};

/**
 * Remote access is the environment's managed Cloudflare tunnel. Whether the
 * user wants it is stored here (`t3 connect` and the web toggle set it); the
 * Spacetime module provisions it for a linked environment; this service asks
 * for it and runs cloudflared with its connector token.
 */
export class RemoteAccess extends Context.Service<
  RemoteAccess,
  {
    readonly linkState: Effect.Effect<
      EnvironmentCloudLinkStateResult,
      ServerSecretStore.SecretStoreError
    >;
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<
      EnvironmentCloudLinkStateResult,
      SpacetimeLinkUnavailableError | ServerSecretStore.SecretStoreError
    >;
    /** Whether T3 Connect holds webhook requests while this environment is offline. */
    readonly setWebhookHold: (
      enabled: boolean,
    ) => Effect.Effect<
      EnvironmentCloudLinkStateResult,
      SpacetimeLinkUnavailableError | ServerSecretStore.SecretStoreError
    >;
    /** Turns remote access off and drops every account link to this environment. */
    readonly unlink: Effect.Effect<
      EnvironmentCloudLinkStateResult,
      SpacetimeLinkUnavailableError | ServerSecretStore.SecretStoreError
    >;
    /** Keeps cloudflared in step with the environment's tunnel until interrupted. */
    readonly supervise: (originPort: number) => Effect.Effect<void>;
    /** Releases the tunnel as the environment goes offline; true when it did. */
    readonly releaseOnShutdown: Effect.Effect<boolean, SpacetimeLinkUnavailableError>;
  }
>()("t3/cloud/RemoteAccess") {}

/** @public */
export const make = Effect.gen(function* () {
  const relay = yield* SpacetimeRelay.SpacetimeRelay;
  const endpointRuntime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const reachability = yield* ConnectReachability.ConnectReachability;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const spacetimeConfigured = Option.isSome(yield* spacetimeUrlConfig);
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const context = yield* Effect.context<
    | ServerSecretStore.ServerSecretStore
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
  >();
  const desired = readRemoteAccessDesired.pipe(Effect.provideContext(context));
  const lock = yield* Semaphore.make(1);
  const originHost = tunnelOriginHost((yield* ServerConfig.ServerConfig).host);
  const originError = originHost === null ? TUNNEL_ORIGIN_UNREACHABLE : null;

  // Only `reconcile`, under `lock`, writes these (`requested` is also reset
  // when remote access is turned on). `supervise` sets `originPort`, and
  // shutdown clears it so `reconcile` never asks for the tunnel again.
  let originPort: number | null = null;
  /** requestTunnel was sent on the current Spacetime connection. */
  let requested = false;
  /** cloudflared runs the current tunnel's connector token. */
  let running = false;
  let error: string | null = null;
  /** cloudflared did not start but may later (installed after startup); `supervise` retries. */
  let startFailed = false;
  const startFailures = yield* Queue.sliding<void>(1);
  let recoveryAllowedAt = Number.NEGATIVE_INFINITY;
  let recoveryCooldownMs = TUNNEL_RECOVERY_COOLDOWN_BASE_MS;

  const stopConnector = endpointRuntime.applyConfig(null).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        running = false;
        startFailed = false;
      }),
    ),
  );

  let saved: string | null = null;
  const savedConnector = secrets
    .get(SAVED_CONNECTOR_SECRET)
    .pipe(
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes).split("\n"))),
      Effect.map(
        Option.flatMap(([tunnelName, connectorToken]) =>
          tunnelName && connectorToken
            ? Option.some({ tunnelName, connectorToken })
            : Option.none(),
        ),
      ),
      Effect.orElseSucceed(Option.none),
    );
  const forgetConnector = secrets.remove(SAVED_CONNECTOR_SECRET).pipe(
    Effect.tap(() => Effect.sync(() => void (saved = null))),
    Effect.ignore,
  );
  const runConnector = Effect.fn("RemoteAccess.runConnector")(function* (
    config: ManagedEndpointRuntime.CloudManagedEndpointConfig,
  ) {
    const status = yield* endpointRuntime.applyConfig(config);
    running = status.status === "running";
    error = status.status === "failed" ? status.reason : null;
    startFailed = status.status === "failed" && status.retryable;
    if (startFailed) yield* Queue.offer(startFailures, undefined);
    const entry = `${config.tunnelName}\n${config.connectorToken}`;
    if (running && saved !== entry) {
      yield* secrets
        .set(SAVED_CONNECTOR_SECRET, new TextEncoder().encode(entry))
        .pipe(Effect.ignore);
      saved = entry;
    }
  });

  const reconcile = (state: SpacetimeRelay.SpacetimeEnvironmentState) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (!state.connected) requested = false;
        const wanted = yield* desired;
        // A Spacetime outage leaves a working tunnel alone, and a restart
        // during one runs the connector it last ran.
        if (!state.connected && wanted && originError === null) {
          if (running) return;
          const last = originPort === null ? Option.none() : yield* savedConnector;
          yield* Option.isSome(last) ? runConnector(last.value) : stopConnector;
          return;
        }
        if (!wanted || !state.linked || originError !== null) {
          requested = false;
          error = null;
          yield* stopConnector;
          yield* forgetConnector;
          // Also catches remote access turned off while Spacetime was away.
          // Turned off, even a tunnel a shutdown released is marked off, which
          // frees its slot under the account's tunnel limit.
          const tunnel = state.tunnel;
          if (state.connected && tunnel && (tunnel.ready || (!wanted && !tunnel.off))) {
            yield* relay
              .releaseTunnel(!wanted)
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to release the managed tunnel", { cause }),
                ),
              );
          }
          return;
        }
        if (originPort === null) return;
        // Released by `sweep` or another server shutting down, or deleted when
        // its account unlinked: ask again.
        if (!state.tunnel || state.tunnel.released) requested = false;
        // Once per connection: the module keeps a tunnel that is already up on
        // this port, and provisions one otherwise.
        if (!requested) {
          const result = yield* Effect.result(
            relay.requestTunnel(originPort, originHost ?? "127.0.0.1"),
          );
          // A refused request is retried on the next change, such as a newly
          // linked account.
          requested = Result.isSuccess(result);
          error = Result.isFailure(result) ? result.failure.message : null;
          if (error !== null)
            yield* Effect.logWarning("Failed to request the managed tunnel", { error });
        }
        if (!state.tunnel?.ready) {
          yield* stopConnector;
          return;
        }
        yield* runConnector({
          connectorToken: state.tunnel.connectorToken,
          tunnelName: state.tunnel.hostname,
        });
      }),
    );
  const reconcileLogged = (state: SpacetimeRelay.SpacetimeEnvironmentState) =>
    reconcile(state).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to reconcile the managed tunnel", { cause }),
      ),
    );

  // Until cloudflared starts or is no longer wanted, so installing it after
  // startup is picked up without turning remote access off and on.
  const retryStart = Effect.gen(function* () {
    for (let attempt = 0; ; attempt++) {
      yield* Effect.sleep(
        Duration.millis(Math.min(START_RETRY_BASE_MS * 2 ** attempt, START_RETRY_MAX_MS)),
      );
      if (!startFailed) return;
      yield* relay.environment.pipe(Effect.flatMap(reconcileLogged));
    }
  });

  // Cloudflare rejects a connector whose tunnel was deleted or whose token no
  // longer matches (or never lets it register), while the module still shows
  // that tunnel as ready. Releasing it makes `reconcile` ask again, which
  // provisions it anew.
  const recoverTunnel = (connectorToken: string) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const state = yield* relay.environment;
          const tunnel = state.tunnel;
          if (!state.connected || originPort === null) return;
          if (!tunnel?.ready || tunnel.connectorToken !== connectorToken) return;
          const now = yield* Clock.currentTimeMillis;
          if (now < recoveryAllowedAt) return;
          recoveryAllowedAt = now + recoveryCooldownMs;
          recoveryCooldownMs = Math.min(recoveryCooldownMs * 2, TUNNEL_RECOVERY_COOLDOWN_MAX_MS);
          yield* Effect.logWarning("The managed tunnel is not connecting; asking for a new one");
          yield* relay.releaseTunnel(false);
        }),
      )
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to replace the managed tunnel", { cause }),
        ),
      );

  // The runtime restarts cloudflared on its own; when that fails, `retryStart` takes over.
  const restartFailed = lock.withPermits(1)(
    Effect.gen(function* () {
      running = false;
      startFailed = true;
      yield* Queue.offer(startFailures, undefined);
    }),
  );

  const linkState = Effect.gen(function* () {
    const state = yield* relay.environment;
    const remoteAccess = yield* desired;
    // Before Spacetime first answers (an outage at startup), the links the
    // last connection saw and the saved connector `reconcile` runs stand in.
    const offline = !state.connected;
    const linked =
      state.linked ||
      (offline &&
        (yield* SpacetimeRelay.readLinkedMarker.pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        )));
    const accountLinked = offline
      ? Option.isSome(
          yield* secrets.get(LINKED_ACCOUNT_SECRET).pipe(Effect.orElseSucceed(Option.none)),
        )
      : state.account !== null;
    const tunnelHostname =
      state.tunnel?.hostname || (offline && running && saved ? saved.split("\n")[0] : "");
    const hostname = tunnelHostname ? { hostname: tunnelHostname } : {};
    // Ready means cloudflared registered with Cloudflare, not just started.
    const connector = running ? yield* endpointRuntime.connection : null;
    const failure =
      originError ||
      state.tunnel?.error ||
      error ||
      (connector?.state === "failing"
        ? connector.error
          ? `The tunnel connector keeps exiting: ${connector.error}`
          : "The tunnel connector keeps exiting."
        : null);
    const tunnelOn = remoteAccess && linked;
    // A not-linked check predates the tunnel config; the next check replaces it.
    const latestReachability = tunnelOn
      ? Option.filter(
          yield* reachability.latest,
          (result) => !(result.status === "unreachable" && result.cause === "not_linked"),
        )
      : Option.none();
    return {
      linked,
      accountLinked,
      remoteAccess,
      ...(state.hooks ? { holdWebhooksWhileOffline: state.hooks.hold } : {}),
      ...(Option.isSome(latestReachability) ? { reachability: latestReachability.value } : {}),
      tunnel: !tunnelOn
        ? { status: "off" }
        : failure
          ? { status: "error", error: failure, ...hostname }
          : connector?.state === "connected" && (offline || state.tunnel?.ready)
            ? { status: "ready", ...hostname }
            : { status: "provisioning", ...hostname },
    } satisfies EnvironmentCloudLinkStateResult;
  });

  const setEnabled = Effect.fn("RemoteAccess.setEnabled")(function* (enabled: boolean) {
    if (enabled && !spacetimeConfigured) {
      return yield* new SpacetimeLinkUnavailableError({
        message: "Remote access needs Live agents. Set T3CODE_SPACETIME_URL on this environment.",
      });
    }
    if (enabled && !ManagedLimits.allowsConnect(policy)) {
      return yield* new SpacetimeLinkUnavailableError({
        message: ManagedLimits.refuseConnect(policy).message,
      });
    }
    yield* setRemoteAccessDesired(enabled).pipe(Effect.provideContext(context));
    if (enabled) {
      requested = false;
      yield* relay.connect;
    }
    yield* relay.environment.pipe(Effect.flatMap(reconcile));
    return yield* linkState;
  });

  const setWebhookHold = Effect.fn("RemoteAccess.setWebhookHold")(function* (enabled: boolean) {
    yield* relay.setHoldWebhooks(enabled);
    return yield* linkState;
  });

  const unlink = Effect.gen(function* () {
    yield* setRemoteAccessDesired(false).pipe(Effect.provideContext(context));
    yield* relay.environment.pipe(Effect.flatMap(reconcile));
    yield* relay.forgetLinks;
    return yield* linkState;
  }).pipe(Effect.withSpan("RemoteAccess.unlink"));

  const supervise = Effect.fn("RemoteAccess.supervise")(function* (port: number) {
    originPort = port;
    if (yield* desired.pipe(Effect.orElseSucceed(() => false))) yield* relay.connect;
    return yield* Effect.all(
      [
        relay.environmentChanges.pipe(Stream.runForEach(reconcileLogged)),
        Stream.fromQueue(startFailures).pipe(Stream.runForEach(() => retryStart)),
        endpointRuntime.recoveryRequests.pipe(Stream.runForEach(recoverTunnel)),
        endpointRuntime.restartFailures.pipe(Stream.runForEach(() => restartFailed)),
        // Clients show the environment reachable from this, not by probing the tunnel.
        endpointRuntime.connectionChanges.pipe(
          Stream.map((connection) => connection.state === "connected"),
          Stream.changes,
          Stream.tap((connected) =>
            Effect.sync(() => {
              if (connected) recoveryCooldownMs = TUNNEL_RECOVERY_COOLDOWN_BASE_MS;
            }),
          ),
          Stream.runForEach(relay.reportTunnelConnected),
        ),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });

  // Cloudflare bills per provisioned tunnel, so an environment that goes
  // offline must not leave its tunnel behind. The module keeps the hostname,
  // and the next start requests a replacement tunnel under the same URL.
  const releaseOnShutdown = Effect.gen(function* () {
    // Reading consumes the marker, so it comes first: one left behind would
    // keep the tunnel on a quit right after the updated server starts.
    const desktopUpdating = yield* desktopUpdateRestartPending.pipe(Effect.provideContext(context));
    if (!spacetimeConfigured) return false;
    const state = yield* relay.environment;
    // Without a connection the last state may be stale or never loaded, so a
    // wanted tunnel is released anyway (the relay opens a short connection).
    const wanted = desired.pipe(Effect.orElseSucceed(() => true));
    if (state.tunnel === null && (state.connected || !(yield* wanted))) return false;
    // An update handoff brings a server straight back, so keep the tunnel:
    // releasing it forces a new one whose route takes 1-2 minutes to
    // propagate, the dominant cost of an update restart.
    const updating =
      desktopUpdating || (yield* pendingUpdateHandoffExists.pipe(Effect.provideContext(context)));
    if (updating) {
      yield* Effect.logInfo("Keeping the managed tunnel across the update restart");
      return false;
    }
    // Stop the local connector before the module deletes the tunnel it serves.
    // `supervise` may outlive this finalizer: without an origin port it no
    // longer asks for the released tunnel again.
    yield* lock.withPermits(1)(
      Effect.suspend(() => {
        originPort = null;
        return stopConnector;
      }),
    );
    yield* relay.releaseTunnel(!(yield* wanted));
    yield* forgetConnector;
    return true;
  });

  return RemoteAccess.of({
    linkState,
    setEnabled,
    setWebhookHold,
    unlink,
    supervise,
    releaseOnShutdown,
  });
});

export const layer = Layer.effect(RemoteAccess, make);
