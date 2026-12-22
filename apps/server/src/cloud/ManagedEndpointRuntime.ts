import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Signature from "effect/crypto/Signature";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpServer from "effect/http/HttpServer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";
import { RELAY_URL_SECRET } from "./config.ts";
import * as EdgeTunnelUplink from "./EdgeTunnelUplink.ts";
import { getOrCreateEnvironmentKeyPairFromSecretStore } from "./environmentKeys.ts";

export interface ManagedEndpointApplyContext {
  readonly localOrigin?: string;
  readonly publicOrigin?: string;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

export type CloudManagedEndpointRuntimeStatus =
  | {
      readonly status: "disabled";
    }
  | {
      readonly status: "failed";
      readonly providerKind: RelayManagedEndpointRuntimeConfig["providerKind"];
      readonly failure: "unsupported-platform" | "not-installed" | "spawn-failed";
      readonly reason: string;
      readonly tunnelId?: string;
      readonly tunnelName?: string;
    }
  | {
      readonly status: "running";
      readonly providerKind: "cloudflare_tunnel" | "t3_relay";
      readonly pid?: number;
      readonly tunnelId?: string;
      readonly tunnelName?: string;
    }
  | {
      readonly status: "unsupported";
      readonly providerKind: RelayManagedEndpointRuntimeConfig["providerKind"];
    };

/** What the running cloudflared reports about itself. `null` fields are not known yet. */
export interface ConnectorFacts {
  readonly pid: number;
  readonly readyConnections: number | null;
  /** The public tunnel hostname from the remote config cloudflared receives once it connects. */
  readonly hostname: string | null;
  /** The local origin that remote config routes the public hostname to. */
  readonly origin: string | null;
  readonly protocol: string | null;
}

export class CloudManagedEndpointRuntime extends Context.Service<
  CloudManagedEndpointRuntime,
  {
    readonly applyConfig: (
      config: RelayManagedEndpointRuntimeConfig | null,
      context?: ManagedEndpointApplyContext,
    ) => Effect.Effect<CloudManagedEndpointRuntimeStatus>;
    /** `null` when no connector is running. */
    readonly inspectConnector: Effect.Effect<ConnectorFacts | null>;
    /** Emits when a connector registers a connection or its readiness changes. */
    readonly readinessChanged: Stream.Stream<void>;
    readonly recoveryRequests: Stream.Stream<RelayManagedEndpointRuntimeConfig>;
    readonly requestRecovery: (config: RelayManagedEndpointRuntimeConfig) => Effect.Effect<void>;
    /**
     * Restarts the connector if it still runs as `pid` and `stillDead` holds once it has
     * the lock. Returns whether it sent the restart.
     */
    readonly restartConnector: (
      pid: number,
      stillDead: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean>;
    readonly tunnelConnected: Stream.Stream<void>;
    /** Whether OpenConnect serves this machine, even while its connector is down; current first. */
    readonly tunnelWanted: Stream.Stream<boolean>;
    readonly withLinkStateLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/cloud/ManagedEndpointRuntime/CloudManagedEndpointRuntime") {}

interface ActiveConnector {
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly executable: RelayClient.AvailableRelayClient;
  readonly scope: Scope.Closeable;
  readonly configKey: string;
  readonly config: RelayManagedEndpointRuntimeConfig;
  readonly startedAtMillis: number;
  readonly registered: Deferred.Deferred<void>;
  readonly metricsAddress: Deferred.Deferred<string>;
  readonly protocol: Ref.Ref<string | null>;
  /** `--protocol http2` came from the automatic fallback, so it rolls back if it never registers. */
  readonly automaticHttp2: boolean;
  readonly superseded: Ref.Ref<ActiveConnector | null>;
}

// An instantly failing relay client otherwise respawns ~100 times/sec and exhausts V8 via tracing.
const isRotatingFileSinkError = Schema.is(RotatingFileSinkError);

const RELAY_RESTART_STABLE_UPTIME_MS = 30_000;
const RELAY_RESTART_BACKOFF_BASE_MS = 1_000;
const RELAY_RESTART_BACKOFF_MAX_MS = 60_000;
// Newly created tunnels can fail authorization briefly while Cloudflare propagates their token.
const TUNNEL_AUTHORIZATION_FAILURES_BEFORE_RECOVERY = 4;
// Unknown rejection wording can leave a dead tunnel unconnected; periodically request recovery.
const CONNECTOR_REGISTRATION_TIMEOUT = Duration.minutes(3);
// cloudflared resolves edges only at startup and can keep dialing stale addresses after a network change.
const CONNECTOR_READINESS_INTERVAL = Duration.seconds(30);
const CONNECTOR_READINESS_REQUEST_TIMEOUT = Duration.seconds(5);
const CONNECTOR_NOT_READY_CHECKS_BEFORE_RESTART = 6;
const CONNECTOR_NOT_READY_CHECKS_MAX = 60;
// cloudflared stuck on a dead HTTP/2 socket can ignore SIGTERM for minutes.
const RELAY_CLIENT_FORCE_KILL_AFTER = Duration.seconds(5);
const RELAY_CLIENT_METRICS_LINE = /\bStarting metrics server on (127\.0\.0\.1:\d+)\/metrics\b/u;
const RELAY_CLIENT_PROTOCOL = /\bprotocol=(\w+)/u;
const RELAY_CLIENT_CONN_INDEX = /\bconnIndex=(\d+)/u;
// cloudflared's metrics server: `/ready` answers 200 or 503 with this body, and
// `/config` holds the ingress rules the edge pushed after the first connection.
const ConnectorReadyBody = Schema.Struct({ readyConnections: Schema.Number });
const ConnectorConfigBody = Schema.Struct({
  config: Schema.Struct({
    ingress: Schema.optional(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            hostname: Schema.optional(Schema.String),
            service: Schema.optional(Schema.String),
          }),
        ),
      ),
    ),
  }),
});
// cloudflared never leaves QUIC after one success. One UDP stall times out every connection
// at once, so timeouts within QUIC_OUTAGE_SPAN_MS of an outage's start are one outage; a
// registered connector also needs two connIndex values and a re-registration in between.
const QUIC_STALLS_BEFORE_HTTP2 = 30;
const QUIC_OUTAGES_BEFORE_HTTP2 = 3;
const QUIC_OUTAGE_SPAN_MS = 10_000;
const QUIC_STALL_WINDOW_MS = 5 * 60_000;
// cloudflared exits when its first QUIC registration times out, before its own fallback runs.
const QUIC_STARTUP_FAILURES_BEFORE_HTTP2 = 3;
// Retry QUIC on a later startup after transient failures or network changes; reuse never renews this hint.
const HTTP2_FALLBACK_TTL_MS = 24 * 60 * 60_000;
const HTTP2_FALLBACK_STATE = "cloud-endpoint-http2-fallback";
const Http2Fallback = Schema.fromJsonString(Schema.Struct({ fellBackAt: Schema.Number }));
const decodeHttp2Fallback = Schema.decodeUnknownOption(Http2Fallback);
const encodeHttp2Fallback = Schema.encodeSync(Http2Fallback);
// A failed background install of the pinned relay client is retried no sooner
// than this, so a crash-looping connector or an offline host does not redownload
// on every reconcile.
const RELAY_CLIENT_INSTALL_RETRY_INTERVAL_MS = 10 * 60_000;
export const RELAY_CLIENT_LOG_FILE = "relay-client.ndjson";

/** Preserve user-chosen PATH binaries and overrides; CLI downloads require consent. */
function needsPinnedRelayClient(executable: RelayClient.RelayClientStatus): boolean {
  return (
    executable.status === "missing" ||
    (executable.status === "available" &&
      executable.source === "managed" &&
      !RelayClient.isPinnedManagedRelayClient(executable))
  );
}

function classifyRelayClientOutput(
  line: string,
): "connected" | "unregistered" | "warning" | "debug" {
  if (/\bRegistered tunnel connection\b/iu.test(line)) {
    return "connected";
  }
  // cloudflared logs a browser closing its request mid-stream as ERR; the tunnel itself is fine.
  if (
    /\bERR\s+(?:Request failed\s+)?error="Incoming request ended abruptly: context canceled"(?:\s|$)/u.test(
      line,
    )
  ) {
    return "debug";
  }
  // cloudflared uses zerolog FTL/PNC for fatal/panic; classify them above debug too.
  if (/\b(?:ERR|WRN|FTL|PNC)\b/u.test(line)) {
    return "warning";
  }
  return /\bINF\b.*\bUnregistered tunnel connection\b/u.test(line) ? "unregistered" : "debug";
}

/** Edge rejection wording varies; any Unauthorized registration error counts. */
export function isRejectedRelayClientTunnelOutput(line: string): boolean {
  return (
    /\bRegister tunnel error from server side\b/iu.test(line) &&
    /error="(?:Unauthorized:[^"]*|Failed to get tunnel|Tunnel not found|Record for tunnel not found|Invalid tunnel secret)"/iu.test(
      line,
    )
  );
}

/** QUIC idle and handshake timeouts; other dial errors such as an unreachable network do not count. */
function isQuicTimeoutOutput(line: string): boolean {
  return /\btimeout: (?:no recent network activity|handshake did not complete in time)\b/u.test(
    line,
  );
}

function isQuicRegistrationTimeoutOutput(line: string): boolean {
  return (
    line.includes("initial tunnel connection failed") &&
    /context deadline exceeded|rpc: connection closed/u.test(line)
  );
}

export function isRetryableManagedEndpointRuntimeStatus(status: unknown): boolean {
  if (typeof status !== "object" || status === null || !("status" in status)) {
    return false;
  }
  if (status.status !== "failed" || !("failure" in status)) {
    return false;
  }
  return status.failure === "not-installed" || status.failure === "spawn-failed";
}

interface ActiveEdgeUplink {
  readonly configKey: string;
  readonly config: RelayManagedEndpointRuntimeConfig;
  readonly uplink: EdgeTunnelUplink.EdgeTunnelUplink;
}

function runtimeConfigKey(config: RelayManagedEndpointRuntimeConfig): string {
  return JSON.stringify({
    providerKind: config.providerKind,
    connectorToken: config.connectorToken,
    tunnelId: config.tunnelId ?? null,
    tunnelName: config.tunnelName ?? null,
    uplinkUrl: config.uplinkUrl ?? null,
    e2eeSupported: config.e2eeSupported ?? null,
  });
}

const stopConnector = (connector: ActiveConnector | null) =>
  connector
    ? Scope.close(connector.scope, Exit.void).pipe(
        Effect.tap(() =>
          Effect.logInfo("Relay client stopped", {
            pid: Number(connector.child.pid),
          }),
        ),
        Effect.ignore,
      )
    : Effect.void;

const stopSuperseded = (connector: ActiveConnector) =>
  Effect.uninterruptible(
    Ref.getAndSet(connector.superseded, null).pipe(Effect.flatMap(stopConnector)),
  );

/** @public */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const relayClient = yield* RelayClient.RelayClient;
  const relayClientLedger = yield* RelayClientLedger.RelayClientLedger;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  // Without OpenConnect no connector ever runs, whoever asks for one.
  const connectAllowed = ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy);
  const httpServerOpt = yield* Effect.serviceOption(HttpServer.HttpServer);
  const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const fileSystemOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const signatureOpt = yield* Effect.serviceOption(Signature.Signature);
  const serverConfig = yield* ServerConfig.ServerConfig;
  const activeRef = yield* Ref.make<ActiveConnector | null>(null);
  const activeUplinkRef = yield* Ref.make<ActiveEdgeUplink | null>(null);
  const desiredConfigRef = yield* Ref.make<RelayManagedEndpointRuntimeConfig | null>(null);
  const tunnelWanted = yield* SubscriptionRef.make(false);
  const recoveryRequests = yield* Queue.sliding<RelayManagedEndpointRuntimeConfig>(1);
  const tunnelConnections = yield* Queue.sliding<void>(1);
  const readinessChanges = yield* Queue.sliding<void>(1);
  const reconcileSemaphore = yield* Semaphore.make(1);
  const restartDelayRef = yield* Ref.make(0);
  const linkStateSemaphore = yield* Semaphore.make(1);
  const runtimeScope = yield* Effect.scope;
  const installInFlightRef = yield* Ref.make(false);
  const lastInstallFailureAtRef = yield* Ref.make<number | null>(null);
  const prunedRef = yield* Ref.make(false);
  const retryLoopRunningRef = yield* Ref.make(false);
  const notReadyChecksBeforeRestartRef = yield* Ref.make(CONNECTOR_NOT_READY_CHECKS_BEFORE_RESTART);
  // The relay client shares the server's process group, so it exits on these signals before the finalizer runs.
  let shutdownSignalReceived = false;
  const onShutdownSignal = () => {
    shutdownSignalReceived = true;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGINT", onShutdownSignal);
      process.on("SIGTERM", onShutdownSignal);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGINT", onShutdownSignal);
        process.off("SIGTERM", onShutdownSignal);
      }),
  );
  // An explicit cloudflared transport in the environment is the user's choice.
  const env = yield* HostProcess.Environment;
  const transportChosenByUser = Option.isSome(
    yield* Config.String("TUNNEL_TRANSPORT_PROTOCOL").pipe(Config.option),
  );
  const previousFallback = transportChosenByUser
    ? Option.none()
    : yield* secrets.get(HTTP2_FALLBACK_STATE).pipe(
        Effect.map(Option.flatMap((bytes) => decodeHttp2Fallback(new TextDecoder().decode(bytes)))),
        Effect.orElseSucceed(() => Option.none()),
      );
  const now = yield* Clock.currentTimeMillis;
  const hasLiveFallback =
    Option.isSome(previousFallback) &&
    now >= previousFallback.value.fellBackAt &&
    now - previousFallback.value.fellBackAt < HTTP2_FALLBACK_TTL_MS;
  const http2Ref = yield* Ref.make(hasLiveFallback);
  // The hint is written at most once per process, so reuse never renews its lifetime.
  // "suspect": its HTTP/2 connector did not register, and a QUIC registration next proves it stale.
  const savedHintRef = yield* Ref.make<"none" | "saved" | "suspect">(
    hasLiveFallback ? "saved" : "none",
  );
  const quicStallsRef = yield* Ref.make<ReadonlyArray<number>>([]);
  const quicStartupFailuresRef = yield* Ref.make(0);
  let reconcileConfig: (
    config: RelayManagedEndpointRuntimeConfig | null,
    context?: ManagedEndpointApplyContext,
    superseded?: ActiveConnector | null,
  ) => Effect.Effect<CloudManagedEndpointRuntimeStatus>;

  const { logsDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const relayClientLogPath = path.join(logsDir, RELAY_CLIENT_LOG_FILE);
  // Synchronous appends avoid a flush timer for this low-volume log.
  const fallbackLoggers = yield* Effect.service(Logger.CurrentLoggers);
  let writeFailureReported = false;
  const relayClientLog = yield* Effect.try({
    try: () =>
      new RotatingFileSink({
        filePath: relayClientLogPath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        throwOnError: true,
      }),
    catch: (cause) =>
      isRotatingFileSinkError(cause)
        ? cause
        : new RotatingFileSinkError({
            operation: "initialize",
            filePath: relayClientLogPath,
            cause,
          }),
  }).pipe(
    Effect.map((sink) =>
      Logger.make((options) => {
        try {
          const entry = Logger.formatJson.log(options);
          const bytes = Buffer.byteLength(entry) + 1;
          sink.write(
            bytes <= 1024 * 1024
              ? `${entry}\n`
              : `${JSON.stringify({
                  timestamp: options.date.toISOString(),
                  level: options.logLevel.toUpperCase(),
                  message: ["Relay client log entry omitted: exceeds 1 MiB", { bytes }],
                })}\n`,
          );
        } catch {
          if (!writeFailureReported) {
            writeFailureReported = true;
            for (const logger of fallbackLoggers) {
              logger.log({
                ...options,
                logLevel: "Warn",
                message: ["Relay client log unavailable", { filePath: relayClientLogPath }],
              });
            }
          }
        }
      }),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Relay client log unavailable", {
        filePath: relayClientLogPath,
        cause: error,
      }).pipe(Effect.as(undefined)),
    ),
  );
  // Forked connector fibers inherit this logger after the applyConfig span ends.
  const withRelayClientLog = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    relayClientLog ? Effect.withLogger(effect, relayClientLog) : effect;

  const stopActive = Effect.uninterruptible(
    Effect.gen(function* () {
      const active = yield* Ref.getAndSet(activeRef, null);
      yield* stopConnector(active);
    }),
  );

  const stopActiveUplink = Effect.gen(function* () {
    const active = yield* Ref.getAndSet(activeUplinkRef, null);
    if (active) {
      yield* Effect.promise(() => active.uplink.stop()).pipe(Effect.ignore);
      yield* Effect.logInfo("Edge tunnel uplink stopped", {
        providerKind: active.config.providerKind,
      });
    }
  });

  // Restore ownership before probing so the supervisor cannot miss an exit.
  const restorePreviousConnector = Effect.fnUntraced(function* (
    previous: ActiveConnector | null,
    fallback: ActiveConnector | null,
  ) {
    if (!previous) return false;
    yield* Ref.set(activeRef, previous);
    const previousRunning = yield* previous.child.isRunning.pipe(Effect.orElseSucceed(() => false));
    if (previousRunning) {
      yield* Queue.offer(readinessChanges, undefined);
      return true;
    }
    yield* Ref.update(activeRef, (current) => (current === previous ? fallback : current));
    return false;
  });

  const restoreSupersededConnector = Effect.fnUntraced(function* (connector: ActiveConnector) {
    if (yield* Deferred.isDone(connector.registered)) return null;
    const previous = yield* Ref.getAndSet(connector.superseded, null);
    if (!previous) return null;
    if (yield* restorePreviousConnector(previous, connector)) {
      const previousUsesHttp2 =
        previous.automaticHttp2 || (yield* Ref.get(previous.protocol)) === "http2";
      if (connector.automaticHttp2 && !previousUsesHttp2) {
        yield* rollBackHttp2("exited before registering");
        yield* Ref.update(savedHintRef, (hint) => (hint === "saved" ? "suspect" : hint));
      }
      yield* stopConnector(connector);
      return previous;
    }
    yield* stopConnector(previous);
    return null;
  }, Effect.uninterruptible);

  const handoffConnector = (
    config: RelayManagedEndpointRuntimeConfig,
    detachPrevious: Effect.Effect<ActiveConnector | null>,
    onStartFailure: (status: CloudManagedEndpointRuntimeStatus) => Effect.Effect<void> = () =>
      Effect.void,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const previous = yield* detachPrevious;
        const status = yield* restore(reconcileConfig(config, undefined, previous)).pipe(
          Effect.onInterrupt(() =>
            Ref.get(activeRef).pipe(
              Effect.flatMap((current) =>
                current === null ? stopConnector(previous) : Effect.void,
              ),
            ),
          ),
        );
        const next = yield* Ref.get(activeRef);
        if (!next) {
          yield* onStartFailure(status);
          if (yield* restorePreviousConnector(previous, null)) {
            return;
          }
          yield* stopConnector(previous);
          yield* Queue.offer(recoveryRequests, config);
        }
      }),
    );
  // Lives until connector exit and starts replacements; avoid nested lifetime spans.
  const superviseConnector = Effect.fnUntraced(
    function* (connector: ActiveConnector) {
      const result = yield* Effect.result(connector.child.exitCode);
      const activeAtExit = yield* Ref.get(activeRef);
      if (
        activeAtExit?.child.pid !== connector.child.pid ||
        activeAtExit.configKey !== connector.configKey
      ) {
        return;
      }
      let registered = yield* Deferred.isDone(connector.registered);
      if (!registered && (yield* Ref.get(connector.superseded)) !== null) {
        const handled = yield* reconcileSemaphore.withPermits(1)(
          Effect.gen(function* () {
            const active = yield* Ref.get(activeRef);
            if (
              active?.child.pid !== connector.child.pid ||
              active.configKey !== connector.configKey
            ) {
              return true;
            }
            const desiredConfig = yield* Ref.get(desiredConfigRef);
            if (
              shutdownSignalReceived ||
              !desiredConfig ||
              desiredConfig.providerKind !== "cloudflare_tunnel" ||
              runtimeConfigKey(desiredConfig) !== connector.configKey
            ) {
              yield* Ref.set(activeRef, null);
              yield* stopConnector(connector);
              return true;
            }
            const previous = yield* restoreSupersededConnector(connector);
            if (!previous) {
              return false;
            }
            yield* Effect.logWarning(
              "Updated relay client exited before registering; keeping previous connector",
              {
                pid: Number(connector.child.pid),
                previousPid: Number(previous.child.pid),
                ...(Result.isSuccess(result)
                  ? { exitCode: Number(result.success) }
                  : { cause: result.failure }),
                tunnelId: connector.config.tunnelId,
                tunnelName: connector.config.tunnelName,
              },
            );
            return true;
          }),
        );
        if (handled) {
          return;
        }
        registered = yield* Deferred.isDone(connector.registered);
      }
      if (connector.automaticHttp2 && !registered) {
        yield* rollBackHttp2("exited before registering");
        yield* Ref.update(savedHintRef, (hint) => (hint === "saved" ? "suspect" : hint));
      } else if (!registered) {
        yield* keepSuspectHint;
      }
      const uptimeMillis = (yield* Clock.currentTimeMillis) - connector.startedAtMillis;
      // Uptime alone is not stability: on a dead resolver cloudflared retries edge discovery past the threshold.
      const stable = uptimeMillis >= RELAY_RESTART_STABLE_UPTIME_MS && registered;
      // Back off outside the semaphore so config changes remain responsive; recheck config afterwards.
      const restartDelayMillis = yield* Ref.modify(restartDelayRef, (current) => {
        if (stable) {
          return [0, RELAY_RESTART_BACKOFF_BASE_MS];
        }
        return [
          current,
          current === 0
            ? RELAY_RESTART_BACKOFF_BASE_MS
            : Math.min(current * 2, RELAY_RESTART_BACKOFF_MAX_MS),
        ];
      });
      if (restartDelayMillis > 0) {
        yield* Effect.logWarning("Relay client is crash-looping; delaying restart", {
          pid: Number(connector.child.pid),
          uptimeMillis,
          restartDelayMillis,
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        });
        yield* Effect.sleep(Duration.millis(restartDelayMillis));
      }
      yield* reconcileSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const active = yield* Ref.get(activeRef);
          if (
            active?.child.pid !== connector.child.pid ||
            active.configKey !== connector.configKey
          ) {
            return;
          }
          yield* Ref.set(activeRef, null);
          yield* stopConnector(connector);

          const desiredConfig = yield* Ref.get(desiredConfigRef);
          if (
            shutdownSignalReceived ||
            !desiredConfig ||
            desiredConfig.providerKind !== "cloudflare_tunnel" ||
            runtimeConfigKey(desiredConfig) !== connector.configKey
          ) {
            return;
          }

          yield* Effect.logWarning("Relay client exited; restarting", {
            pid: Number(connector.child.pid),
            ...(Result.isSuccess(result)
              ? { exitCode: Number(result.success) }
              : { cause: result.failure }),
            tunnelId: connector.config.tunnelId,
            tunnelName: connector.config.tunnelName,
          });
          yield* Queue.offer(recoveryRequests, connector.config);
          yield* reconcileConfig(desiredConfig);
        }),
      );
    },
    Effect.catchCause((cause) => Effect.logWarning("Relay client supervisor failed", { cause })),
  );

  // Keep the old connector until its replacement registers, preserving the relay connection.
  const installPinnedRelayClient = Effect.acquireUseRelease(
    Ref.getAndSet(installInFlightRef, true),
    (alreadyInFlight) =>
      alreadyInFlight
        ? Effect.void
        : Effect.logInfo("Installing the pinned relay client", {
            version: RelayClient.CLOUDFLARED_VERSION,
          }).pipe(
            Effect.andThen(
              relayClient.install.pipe(
                Effect.tap(() => Ref.set(lastInstallFailureAtRef, null)),
                Effect.flatMap((installed) =>
                  reconcileSemaphore.withPermits(1)(
                    Effect.gen(function* () {
                      const desiredConfig = yield* Ref.get(desiredConfigRef);
                      if (!desiredConfig || desiredConfig.providerKind !== "cloudflare_tunnel")
                        return;
                      const active = yield* Ref.get(activeRef);
                      // Self-updated binaries share the pinned path; compare versions to detect replacements.
                      if (
                        active?.executable.executablePath === installed.executablePath &&
                        active.executable.version === installed.version
                      ) {
                        return;
                      }
                      // A scanner can block a fresh binary's probe; retry instead of restarting onto the older binary.
                      const resolved = yield* relayClient.resolve;
                      if (
                        resolved.status !== "available" ||
                        resolved.executablePath !== installed.executablePath ||
                        resolved.version !== installed.version
                      ) {
                        return;
                      }
                      yield* Effect.logInfo("Relay client installed; moving the connector to it", {
                        version: installed.version,
                        previousVersion: active?.executable.version,
                      });
                      yield* handoffConnector(
                        desiredConfig,
                        Ref.getAndSet(activeRef, null),
                        (status) =>
                          Effect.logWarning("Relay client did not start after the update", status),
                      );
                    }),
                  ),
                ),
                Effect.catchTags({
                  RelayClientInstallError: (error) =>
                    Clock.currentTimeMillis.pipe(
                      Effect.flatMap((failedAt) => Ref.set(lastInstallFailureAtRef, failedAt)),
                      Effect.andThen(
                        Effect.logWarning("Could not install the pinned relay client", {
                          reason: error.reason,
                          message: error.message,
                          cause: error.cause,
                        }),
                      ),
                    ),
                }),
              ),
            ),
          ),
    (alreadyInFlight) => (alreadyInFlight ? Effect.void : Ref.set(installInFlightRef, false)),
  );

  const ensurePinnedRelayClient = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const lastFailureAt = yield* Ref.get(lastInstallFailureAtRef);
    if (lastFailureAt !== null && now - lastFailureAt < RELAY_CLIENT_INSTALL_RETRY_INTERVAL_MS) {
      return;
    }
    yield* installPinnedRelayClient;
  }).pipe(Effect.forkIn(runtimeScope), Effect.asVoid);

  // Retry installs skipped by applyConfig without the failure gate.
  const retryPinnedRelayClientInstall = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.millis(RELAY_CLIENT_INSTALL_RETRY_INTERVAL_MS));
      const desiredConfig = yield* Ref.get(desiredConfigRef);
      if (!desiredConfig || desiredConfig.providerKind !== "cloudflare_tunnel") return;
      // An installed pin still needs activation after a failed probe or while an older connector runs.
      const active = yield* Ref.get(activeRef);
      if (active && !needsPinnedRelayClient(active.executable)) {
        if ((yield* Ref.get(active.superseded)) === null) return;
        continue;
      }
      yield* installPinnedRelayClient;
    }
  }).pipe(Effect.ensuring(Ref.set(retryLoopRunningRef, false)));

  const startPinnedRelayClientRetries = Effect.gen(function* () {
    if (yield* Ref.getAndSet(retryLoopRunningRef, true)) return;
    yield* Effect.forkIn(retryPinnedRelayClientInstall, runtimeScope);
  });

  // Registration retries can last for the connector lifetime; keep this loop untraced.
  const watchConnectorRegistration = Effect.fnUntraced(
    function* (connector: ActiveConnector) {
      yield* Effect.sleep(CONNECTOR_REGISTRATION_TIMEOUT);
      if (yield* Deferred.isDone(connector.registered)) return true;
      if (connector.automaticHttp2) {
        yield* Effect.logWarning("Relay client has not registered over HTTP/2; restarting it", {
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        });
        // The supervisor rolls back to automatic transport and restarts it.
        yield* connector.child
          .kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER })
          .pipe(Effect.ignore);
        return true;
      }
      yield* Effect.logWarning(
        "Relay client has not registered a tunnel connection; requesting recovery",
        {
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        },
      );
      yield* Queue.offer(recoveryRequests, connector.config);
      return false;
    },
    Effect.repeat({ until: (connected) => connected }),
  );

  // Only an explicit 503 counts: a failed request says nothing about the
  // Readiness polling runs for the connector lifetime; keep this loop untraced.
  const watchConnectorReadiness = Effect.fnUntraced(function* (connector: ActiveConnector) {
    const readyUrl = `http://${yield* Deferred.await(connector.metricsAddress)}/ready`;
    let notReadyChecks = 0;
    let lastReady: boolean | null = null;
    while (true) {
      yield* Effect.sleep(CONNECTOR_READINESS_INTERVAL);
      const status = yield* httpClient.get(readyUrl).pipe(
        Effect.map((response) => response.status),
        Effect.scoped,
        Effect.withTracerEnabled(false),
        Effect.timeoutOption(CONNECTOR_READINESS_REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => Option.none<number>()),
      );
      if (Option.isNone(status)) continue;
      if (status.value === 200 || status.value === 503) {
        const ready = status.value === 200;
        if (ready !== lastReady) yield* Queue.offer(readinessChanges, undefined);
        lastReady = ready;
      }
      if (status.value === 200) {
        notReadyChecks = 0;
        yield* Ref.set(notReadyChecksBeforeRestartRef, CONNECTOR_NOT_READY_CHECKS_BEFORE_RESTART);
        continue;
      }
      if (status.value !== 503) continue;
      notReadyChecks += 1;
      const threshold = yield* Ref.get(notReadyChecksBeforeRestartRef);
      if (notReadyChecks < threshold) continue;
      notReadyChecks = 0;
      yield* Ref.set(
        notReadyChecksBeforeRestartRef,
        Math.min(threshold * 2, CONNECTOR_NOT_READY_CHECKS_MAX),
      );
      yield* Effect.logWarning("Relay client has no tunnel connection; restarting it", {
        pid: Number(connector.child.pid),
        notReadyChecks: threshold,
        tunnelId: connector.config.tunnelId,
        tunnelName: connector.config.tunnelName,
      });
      yield* connector.child
        .kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER })
        .pipe(Effect.ignore);
    }
  });

  // QUIC also failing is an outage, not proof that the hint is stale.
  const keepSuspectHint = Ref.update(savedHintRef, (hint) => (hint === "suspect" ? "saved" : hint));

  const forgetStaleHttp2Fallback = Effect.fnUntraced(function* () {
    if ((yield* Ref.get(savedHintRef)) !== "suspect") return;
    yield* Ref.set(savedHintRef, "none");
    yield* secrets
      .remove(HTTP2_FALLBACK_STATE)
      .pipe(
        Effect.catch(() => Effect.logWarning("Could not remove the relay client HTTP/2 fallback")),
      );
  });

  // New QUIC evidence is required before another automatic switch.
  const rollBackHttp2 = Effect.fnUntraced(function* (reason: string) {
    yield* Ref.set(http2Ref, false);
    yield* Ref.set(quicStallsRef, []);
    yield* Ref.set(quicStartupFailuresRef, 0);
    yield* Effect.logWarning("Relay client did not connect over HTTP/2; returning to auto", {
      reason,
    });
  });

  const rememberHttp2Fallback = Effect.fnUntraced(function* () {
    yield* Ref.set(http2Ref, true);
    if ((yield* Ref.getAndSet(savedHintRef, "saved")) !== "none") return;
    yield* secrets
      .set(
        HTTP2_FALLBACK_STATE,
        new TextEncoder().encode(
          encodeHttp2Fallback({ fellBackAt: yield* Clock.currentTimeMillis }),
        ),
      )
      .pipe(
        Effect.catch(() => Effect.logWarning("Could not persist the relay client HTTP/2 fallback")),
      );
  });

  const switchToHttp2 = Effect.fnUntraced(function* (
    connector: ActiveConnector,
    onlyIfUnregistered = false,
  ) {
    // A registration that won the race for the lock proves QUIC works after all.
    if (onlyIfUnregistered && (yield* Deferred.isDone(connector.registered))) return;
    const active = yield* Ref.get(activeRef);
    const desiredConfig = yield* Ref.get(desiredConfigRef);
    if ((yield* Ref.get(http2Ref)) || active !== connector || !desiredConfig) return;
    yield* Ref.set(http2Ref, true);
    yield* Effect.logWarning("Relay client keeps losing QUIC connections; switching to HTTP/2", {
      pid: Number(connector.child.pid),
      tunnelId: connector.config.tunnelId,
      tunnelName: connector.config.tunnelName,
    });
    // Shutdown must not interrupt cleanup after active ownership is cleared.
    yield* handoffConnector(
      desiredConfig,
      Ref.getAndSet(connector.superseded, null).pipe(Effect.tap(() => stopActive)),
    );
  }, reconcileSemaphore.withPermits(1));

  const noteQuicStartupFailure = Effect.fnUntraced(function* (connector: ActiveConnector) {
    if (transportChosenByUser || (yield* Ref.get(http2Ref))) return;
    if ((yield* Ref.get(activeRef)) !== connector) return;
    yield* keepSuspectHint;
    const failures = yield* Ref.updateAndGet(quicStartupFailuresRef, (count) => count + 1);
    if (failures < QUIC_STARTUP_FAILURES_BEFORE_HTTP2) return;
    yield* Ref.set(quicStartupFailuresRef, 0);
    // The exiting connector is restarted by its supervisor, which now picks HTTP/2.
    yield* Ref.set(http2Ref, true);
    yield* Effect.logWarning("Relay client keeps failing QUIC registration; switching to HTTP/2", {
      pid: Number(connector.child.pid),
      tunnelId: connector.config.tunnelId,
      tunnelName: connector.config.tunnelName,
    });
  });

  const observeConnectorOutput = (connector: ActiveConnector) => {
    let rejectedRegistrations = 0;
    let quicOutages: ReadonlyArray<{
      readonly start: number;
      readonly indexes: ReadonlySet<string>;
    }> = [];
    // A timeout came after the last registration, so later timeouts continue that outage.
    let quicOutageOpen = false;

    const noteQuicStall = Effect.fnUntraced(function* (line: string) {
      if (transportChosenByUser || (yield* Ref.get(http2Ref))) return;
      const now = yield* Clock.currentTimeMillis;
      if ((yield* Ref.get(activeRef)) !== connector) return;
      const registered = yield* Deferred.isDone(connector.registered);
      const stalls = yield* Ref.updateAndGet(quicStallsRef, (previous) => [
        ...previous.filter((at) => now - at < QUIC_STALL_WINDOW_MS),
        now,
      ]);
      const index = RELAY_CLIENT_CONN_INDEX.exec(line)?.[1];
      const added = index === undefined ? [] : [index];
      const recent = quicOutages.filter((outage) => now - outage.start < QUIC_STALL_WINDOW_MS);
      const newest = recent.at(-1);
      const joinsNewest =
        newest !== undefined &&
        (now - newest.start < QUIC_OUTAGE_SPAN_MS || (registered && quicOutageOpen));
      quicOutages = joinsNewest
        ? [...recent.slice(0, -1), { ...newest, indexes: new Set([...newest.indexes, ...added]) }]
        : [...recent, { start: now, indexes: new Set(added) }];
      quicOutageOpen = true;
      // Before registration only connIndex=0 dials, so each startup outage counts.
      const outages = quicOutages.filter((outage) => !registered || outage.indexes.size >= 2);
      const repeated = outages.length >= QUIC_OUTAGES_BEFORE_HTTP2;
      if (!repeated && stalls.length < QUIC_STALLS_BEFORE_HTTP2) return;
      quicOutages = [];
      yield* Ref.set(quicStallsRef, []);
      yield* Effect.logWarning("Relay client QUIC connections keep timing out; requesting HTTP/2", {
        reason: repeated ? "repeated-outages" : "sustained-stall",
        outages: outages.length,
        stalls: stalls.length,
        windowMs: QUIC_STALL_WINDOW_MS,
        pid: Number(connector.child.pid),
        tunnelId: connector.config.tunnelId,
        tunnelName: connector.config.tunnelName,
      });
      // Stopping the connector interrupts the output observer that called this.
      yield* Effect.forkIn(switchToHttp2(connector, !registered), runtimeScope);
    });

    return connector.child.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => line.trim()),
      Stream.filter((line) => line.length > 0),
      Stream.runForEach((line) => {
        const output = line.replaceAll(connector.config.connectorToken, "<redacted>");
        const attributes = {
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
          output,
        };
        switch (classifyRelayClientOutput(line)) {
          case "connected": {
            rejectedRegistrations = 0;
            const protocol = RELAY_CLIENT_PROTOCOL.exec(line)?.[1] ?? null;
            return Deferred.succeed(connector.registered, undefined).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  quicOutageOpen = false;
                }),
              ),
              Effect.andThen(Ref.set(quicStartupFailuresRef, 0)),
              Effect.andThen(Ref.set(connector.protocol, protocol)),
              // Covers our forced HTTP/2 and cloudflared's own fallback under `auto`. A connector
              // detached during an upgrade still reports output but must not change the fallback.
              Effect.andThen(
                Ref.get(activeRef).pipe(
                  Effect.flatMap((active) =>
                    transportChosenByUser || active !== connector
                      ? Effect.void
                      : protocol === "http2"
                        ? rememberHttp2Fallback()
                        : protocol === "quic"
                          ? forgetStaleHttp2Fallback()
                          : Effect.void,
                  ),
                ),
              ),
              Effect.andThen(
                Effect.logInfo("Relay client tunnel connection registered", attributes),
              ),
              Effect.andThen(Queue.offer(tunnelConnections, undefined)),
              Effect.andThen(Queue.offer(readinessChanges, undefined)),
              Effect.andThen(
                RelayClient.isPinnedManagedRelayClient(connector.executable)
                  ? Ref.getAndSet(prunedRef, true).pipe(
                      Effect.flatMap((pruned) =>
                        pruned ? Effect.void : relayClient.pruneManagedVersions,
                      ),
                    )
                  : Effect.void,
              ),
              Effect.asVoid,
            );
          }
          case "unregistered":
            return Effect.logInfo("Relay client tunnel connection unregistered", attributes);
          case "warning":
            if (isQuicTimeoutOutput(line)) {
              return noteQuicStall(line).pipe(
                Effect.andThen(
                  Effect.logWarning("Relay client reported a transport warning", attributes),
                ),
              );
            }
            if (isQuicRegistrationTimeoutOutput(line)) {
              return noteQuicStartupFailure(connector).pipe(
                Effect.andThen(
                  Effect.logWarning("Relay client reported a transport warning", attributes),
                ),
              );
            }
            if (isRejectedRelayClientTunnelOutput(line)) {
              rejectedRegistrations += 1;
              if (rejectedRegistrations >= TUNNEL_AUTHORIZATION_FAILURES_BEFORE_RECOVERY) {
                rejectedRegistrations = 0;
                return Effect.logWarning(
                  "Relay client tunnel was rejected; requesting recovery",
                  attributes,
                ).pipe(
                  Effect.andThen(Queue.offer(recoveryRequests, connector.config)),
                  Effect.asVoid,
                );
              }
            }
            return Effect.logWarning("Relay client reported a transport warning", attributes);
          case "debug": {
            const metricsAddress = RELAY_CLIENT_METRICS_LINE.exec(line)?.[1];
            return metricsAddress
              ? Deferred.succeed(connector.metricsAddress, metricsAddress).pipe(
                  Effect.andThen(Effect.logDebug("Relay client output", attributes)),
                )
              : Effect.logDebug("Relay client output", attributes);
          }
        }
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Relay client output observer failed", {
          cause,
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        }),
      ),
    );
  };

  const resolveLocalOrigin = (context?: ManagedEndpointApplyContext): string | null => {
    if (context?.localOrigin) {
      return context.localOrigin;
    }
    if (Option.isSome(httpServerOpt)) {
      const address = httpServerOpt.value.address;
      if (typeof address !== "string" && "port" in address) {
        return `http://${loopbackUrlHostForAddress(address)}:${address.port}`;
      }
    }
    return null;
  };

  const resolveEnvironmentId = Effect.fnUntraced(function* (context?: ManagedEndpointApplyContext) {
    if (context?.descriptor?.environmentId) {
      return context.descriptor.environmentId;
    }
    if (Option.isSome(serverEnvOpt)) {
      return yield* serverEnvOpt.value.getEnvironmentId;
    }
    if (Option.isSome(fileSystemOpt)) {
      const persisted = yield* fileSystemOpt.value
        .readFileString(serverConfig.environmentIdPath)
        .pipe(
          Effect.map((s) => s.trim()),
          Effect.orElseSucceed(() => ""),
        );
      if (persisted.length > 0) {
        return EnvironmentId.make(persisted);
      }
    }
    return null;
  });

  const reconcileT3Relay = Effect.fn("CloudManagedEndpointRuntime.reconcileT3Relay")(function* (
    config: RelayManagedEndpointRuntimeConfig,
    context?: ManagedEndpointApplyContext,
  ) {
    yield* stopActive;
    const nextConfigKey = runtimeConfigKey(config);
    const activeUplink = yield* Ref.get(activeUplinkRef);
    if (activeUplink?.configKey === nextConfigKey) {
      return {
        status: "running",
        providerKind: "t3_relay",
        ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
        ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    yield* stopActiveUplink;

    const localOrigin = resolveLocalOrigin(context);
    if (!localOrigin) {
      return {
        status: "failed",
        providerKind: "t3_relay",
        failure: "spawn-failed",
        reason: "Could not resolve loopback HTTP origin for t3_relay uplink.",
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    const environmentId = yield* resolveEnvironmentId(context);
    let uplinkUrl = config.uplinkUrl?.trim();
    if (!uplinkUrl) {
      const relayUrlBytes = yield* secrets
        .get(RELAY_URL_SECRET)
        .pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(relayUrlBytes) && environmentId) {
        const relayUrl = new TextDecoder().decode(relayUrlBytes.value).trim().replace(/\/+$/u, "");
        uplinkUrl = `${relayUrl.replace(/^http(s?):/u, "ws$1:")}/v2/uplink/${encodeURIComponent(environmentId)}`;
      }
    }
    if (!uplinkUrl) {
      return {
        status: "failed",
        providerKind: "t3_relay",
        failure: "spawn-failed",
        reason: "Missing uplinkUrl for t3_relay managed endpoint.",
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    const keyPair = Option.isSome(signatureOpt)
      ? yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets).pipe(
          Effect.provideService(Signature.Signature, signatureOpt.value),
          Effect.orElseSucceed(() => null),
        )
      : null;
    if (!keyPair || !environmentId) {
      return {
        status: "failed",
        providerKind: "t3_relay",
        failure: "spawn-failed",
        reason: "Environment signing key pair or environmentId is unavailable.",
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    const hostPlatform = yield* HostProcess.Platform;
    const hostArchitecture = yield* HostProcess.Architecture;
    const fallbackDescriptor: ExecutionEnvironmentDescriptor = context?.descriptor ?? {
      environmentId,
      label: "T3 Environment",
      platform: {
        os:
          hostPlatform === "darwin"
            ? "darwin"
            : hostPlatform === "linux"
              ? "linux"
              : hostPlatform === "win32"
                ? "windows"
                : "unknown",
        arch: hostArchitecture === "arm64" ? "arm64" : hostArchitecture === "x64" ? "x64" : "other",
      },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: true },
    };

    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const runFork = Effect.runForkWith(yield* Effect.context<never>());

    const getDescriptor = async (): Promise<ExecutionEnvironmentDescriptor> => {
      if (Option.isSome(serverEnvOpt)) {
        return await runPromise(serverEnvOpt.value.getDescriptor);
      }
      if (context?.descriptor) {
        return context.descriptor;
      }
      return await runPromise(
        httpClient.get(`${localOrigin}/.well-known/t3/environment`).pipe(
          Effect.flatMap((res) =>
            res.status >= 200 && res.status < 300
              ? res.json.pipe(Effect.map((raw) => raw as ExecutionEnvironmentDescriptor))
              : Effect.succeed(fallbackDescriptor),
          ),
          Effect.scoped,
          Effect.orElseSucceed(() => fallbackDescriptor),
        ),
      );
    };

    const publicOrigin = (() => {
      const explicit = context?.publicOrigin?.trim();
      if (explicit) return explicit;
      const tunnelName = config.tunnelName?.trim();
      if (!tunnelName || /[\s/?#]/u.test(tunnelName) || !tunnelName.includes(".")) {
        return undefined;
      }
      return URL.parse(`https://${tunnelName}`)?.origin;
    })();

    const startOutcome = yield* Effect.promise(async () => {
      try {
        const uplink = new EdgeTunnelUplink.EdgeTunnelUplink({
          uplinkUrl,
          connectorToken: config.connectorToken,
          localOrigin,
          environmentId,
          environmentPublicKeyPem: keyPair.publicKey,
          environmentPrivateKeyPem: keyPair.privateKey,
          getDescriptor,
          ...(config.e2eeSupported !== undefined ? { e2eeSupported: config.e2eeSupported } : {}),
          ...(config.tunnelName ? { publicHostname: config.tunnelName } : {}),
          ...(publicOrigin ? { publicOrigin } : {}),
          onConnected: () => {
            runFork(
              Queue.offer(tunnelConnections, undefined).pipe(
                Effect.andThen(Queue.offer(readinessChanges, undefined)),
              ),
            );
          },
          onDisconnected: () => {
            runFork(Queue.offer(readinessChanges, undefined));
          },
        });
        await uplink.start();
        return { ok: true as const, uplink };
      } catch (cause) {
        return {
          ok: false as const,
          reason: cause instanceof Error ? cause.message : String(cause),
        };
      }
    });

    if (!startOutcome.ok) {
      return {
        status: "failed",
        providerKind: "t3_relay",
        failure: "spawn-failed",
        reason: startOutcome.reason,
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    yield* Ref.set(activeUplinkRef, {
      configKey: nextConfigKey,
      config,
      uplink: startOutcome.uplink,
    });
    yield* Effect.logInfo("Edge tunnel uplink started", {
      providerKind: "t3_relay",
      localOrigin,
    });
    return {
      status: "running",
      providerKind: "t3_relay",
      ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
      ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
    } satisfies CloudManagedEndpointRuntimeStatus;
  });

  reconcileConfig = Effect.fn("CloudManagedEndpointRuntime.reconcileConfig")(function* (
    config: RelayManagedEndpointRuntimeConfig | null,
    context?: ManagedEndpointApplyContext,
    superseded: ActiveConnector | null = null,
  ) {
    if (!config) {
      yield* stopActive;
      yield* stopActiveUplink;
      return { status: "disabled" } satisfies CloudManagedEndpointRuntimeStatus;
    }
    if (config.providerKind === "t3_relay") {
      return yield* reconcileT3Relay(config, context);
    }
    if (config.providerKind !== "cloudflare_tunnel") {
      yield* stopActive;
      yield* stopActiveUplink;
      return {
        status: "unsupported",
        providerKind: config.providerKind,
      } satisfies CloudManagedEndpointRuntimeStatus;
    }
    yield* stopActiveUplink;

    const nextConfigKey = runtimeConfigKey(config);
    const active = yield* Ref.get(activeRef);
    if (active?.configKey === nextConfigKey) {
      const isRunning = yield* active.child.isRunning.pipe(Effect.orElseSucceed(() => false));
      const kept = isRunning ? active : yield* restoreSupersededConnector(active);
      if (kept) {
        return {
          status: "running",
          providerKind: "cloudflare_tunnel",
          pid: Number(kept.child.pid),
          ...(kept.config.tunnelId ? { tunnelId: kept.config.tunnelId } : {}),
          ...(kept.config.tunnelName ? { tunnelName: kept.config.tunnelName } : {}),
        } satisfies CloudManagedEndpointRuntimeStatus;
      }
    }

    yield* stopActive;

    const executable = yield* relayClient.resolve;
    if (needsPinnedRelayClient(executable)) {
      yield* ensurePinnedRelayClient;
      yield* startPinnedRelayClientRetries;
    }
    if (executable.status !== "available") {
      return {
        status: "failed",
        providerKind: "cloudflare_tunnel",
        failure: executable.status === "unsupported" ? "unsupported-platform" : "not-installed",
        reason:
          executable.status === "unsupported"
            ? `Relay client is unsupported on ${executable.platform}-${executable.arch}.`
            : "The relay client is not installed.",
        ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
        ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    const http2 = yield* Ref.get(http2Ref);
    const connectorScope = yield* Scope.make("sequential");
    // Added before the spawn so it runs after the spawner's finalizer has stopped the client.
    let forgetRelayClient: Effect.Effect<void> = Effect.void;
    yield* Scope.addFinalizer(
      connectorScope,
      Effect.suspend(() => forgetRelayClient),
    );
    const child = yield* Effect.uninterruptibleMask((restore) =>
      restore(
        spawner
          .spawn(
            ChildProcess.make(
              executable.executablePath,
              [
                "tunnel",
                "--no-autoupdate",
                "--loglevel",
                "info",
                "--output",
                "default",
                "--metrics",
                "127.0.0.1:0",
                ...(http2 ? ["--protocol", "http2"] : []),
                "run",
              ],
              {
                detached: false,
                forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER,
                env: {
                  ...env,
                  // cloudflared otherwise still offers the edge classical P-256 key agreement. The
                  // user's own value wins; reading it finds any spelling on Windows, where a second
                  // spelling of the name would lose to this one.
                  ...(env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: "true" }),
                  TUNNEL_TOKEN: config.connectorToken,
                },
                shell: false,
                stderr: "pipe",
                stdout: "pipe",
              },
            ),
          )
          .pipe(
            Effect.provideService(Scope.Scope, connectorScope),
            Effect.tap((child) =>
              Effect.logInfo("Relay client process started; waiting for tunnel connection", {
                pid: Number(child.pid),
                source: executable.source,
                version: executable.version,
                protocol: http2 ? "http2" : "auto",
                tunnelId: config.tunnelId,
                tunnelName: config.tunnelName,
              }),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("Failed to start relay client", {
                cause,
                tunnelId: config.tunnelId,
                tunnelName: config.tunnelName,
              }).pipe(
                Effect.andThen(Scope.close(connectorScope, Exit.void).pipe(Effect.ignore)),
                Effect.andThen(http2 ? rollBackHttp2("failed to start") : Effect.void),
                Effect.as({
                  status: "failed",
                  providerKind: "cloudflare_tunnel",
                  failure: "spawn-failed",
                  reason: String(cause),
                  ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
                  ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
                } satisfies CloudManagedEndpointRuntimeStatus),
              ),
            ),
          ),
      ).pipe(
        Effect.onInterrupt(() => Scope.close(connectorScope, Exit.void).pipe(Effect.ignore)),
        // Same region as the spawn: an interrupt before activeRef owns the connector would
        // leave its client open or unwatched.
        Effect.tap((child) =>
          "status" in child
            ? Effect.void
            : Effect.gen(function* () {
                forgetRelayClient = yield* relayClientLedger.track(Number(child.pid));
                const connector = {
                  child,
                  executable,
                  scope: connectorScope,
                  configKey: nextConfigKey,
                  config,
                  startedAtMillis: yield* Clock.currentTimeMillis,
                  registered: yield* Deferred.make<void>(),
                  metricsAddress: yield* Deferred.make<string>(),
                  protocol: yield* Ref.make<string | null>(null),
                  automaticHttp2: http2,
                  superseded: yield* Ref.make<ActiveConnector | null>(superseded),
                } satisfies ActiveConnector;
                yield* Ref.set(activeRef, connector);
                if (superseded) {
                  yield* Scope.addFinalizer(connectorScope, stopSuperseded(connector));
                  yield* Effect.forkIn(
                    restore(
                      Deferred.await(connector.registered).pipe(
                        Effect.andThen(stopSuperseded(connector)),
                      ),
                    ),
                    connectorScope,
                  );
                }
                yield* Effect.forkIn(restore(observeConnectorOutput(connector)), connectorScope);
                yield* Effect.forkIn(restore(superviseConnector(connector)), connectorScope);
                yield* Effect.forkIn(
                  restore(watchConnectorRegistration(connector)),
                  connectorScope,
                );
                yield* Effect.forkIn(restore(watchConnectorReadiness(connector)), connectorScope);
              }),
        ),
      ),
    );

    if ("status" in child && child.status === "failed") {
      return child;
    }

    if (!("status" in child)) {
      return {
        status: "running",
        providerKind: "cloudflare_tunnel",
        pid: Number(child.pid),
        ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
        ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    return {
      status: "failed",
      providerKind: "cloudflare_tunnel",
      failure: "spawn-failed",
      reason: "Relay client did not start.",
      ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
      ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
    } satisfies CloudManagedEndpointRuntimeStatus;
  });

  const applyConfig = Effect.fn("CloudManagedEndpointRuntime.applyConfig")(
    (requested: RelayManagedEndpointRuntimeConfig | null, context?: ManagedEndpointApplyContext) =>
      reconcileSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const config = connectAllowed ? requested : null;
          // Keep backoff when recovery returns the same tunnel/token, or every recovery respawns a crash loop.
          const desired = yield* Ref.get(desiredConfigRef);
          const unchanged =
            desired !== null &&
            config !== null &&
            runtimeConfigKey(desired) === runtimeConfigKey(config);
          if (!unchanged) {
            yield* Ref.set(restartDelayRef, 0);
          }
          yield* Ref.set(desiredConfigRef, config);
          yield* SubscriptionRef.set(tunnelWanted, config !== null);
          return yield* reconcileConfig(config, context);
        }),
      ),
    withRelayClientLog,
  );

  const restartConnector = Effect.fn("CloudManagedEndpointRuntime.restartConnector")(function* (
    pid: number,
    stillDead: Effect.Effect<boolean>,
  ) {
    const active = yield* Ref.get(activeRef);
    if (!active || Number(active.child.pid) !== pid || !(yield* stillDead)) return false;
    yield* Effect.logWarning(
      "Cloudflare has no live connection from the relay client; restarting it",
      { pid, tunnelId: active.config.tunnelId, tunnelName: active.config.tunnelName },
    );
    // The supervisor starts the replacement with its usual crash-loop backoff.
    return yield* active.child.kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  }, reconcileSemaphore.withPermits(1));

  const readMetrics = <S extends Schema.Decoder<unknown>>(url: string, schema: S) =>
    httpClient.get(url).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.scoped,
      Effect.withTracerEnabled(false),
      Effect.timeoutOption(CONNECTOR_READINESS_REQUEST_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  const inspectConnector = Effect.gen(function* () {
    const activeUplink = yield* Ref.get(activeUplinkRef);
    if (activeUplink) {
      return {
        pid: process.pid,
        readyConnections: activeUplink.uplink.isConnected ? 1 : 0,
        hostname: activeUplink.uplink.publicHostname,
        origin: activeUplink.uplink.localOrigin,
        protocol: "edge_ws",
      } satisfies ConnectorFacts;
    }
    const active = yield* Ref.get(activeRef);
    if (!active || !(yield* active.child.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
      return null;
    }
    const pid = Number(active.child.pid);
    const protocol = yield* Ref.get(active.protocol);
    if (!(yield* Deferred.isDone(active.metricsAddress))) {
      return {
        pid,
        readyConnections: null,
        hostname: null,
        origin: null,
        protocol,
      } satisfies ConnectorFacts;
    }
    const metricsUrl = `http://${yield* Deferred.await(active.metricsAddress)}`;
    const [ready, config] = yield* Effect.all(
      [
        readMetrics(`${metricsUrl}/ready`, ConnectorReadyBody),
        readMetrics(`${metricsUrl}/config`, ConnectorConfigBody),
      ],
      { concurrency: 2 },
    );
    const hostnameRule = config?.config.ingress?.find((rule) => rule.hostname);
    return {
      pid,
      readyConnections: ready?.readyConnections ?? null,
      hostname: hostnameRule?.hostname ?? null,
      origin: hostnameRule?.service ?? null,
      protocol,
    } satisfies ConnectorFacts;
  });

  const runtime = CloudManagedEndpointRuntime.of({
    applyConfig,
    inspectConnector,
    readinessChanged: Stream.fromQueue(readinessChanges),
    recoveryRequests: Stream.fromQueue(recoveryRequests),
    requestRecovery: Effect.fn("CloudManagedEndpointRuntime.requestRecovery")(function (config) {
      return Queue.offer(recoveryRequests, config).pipe(Effect.asVoid);
    }),
    restartConnector,
    tunnelConnected: Stream.fromQueue(tunnelConnections),
    tunnelWanted: SubscriptionRef.changes(tunnelWanted),
    withLinkStateLock: linkStateSemaphore.withPermits(1),
  });

  yield* Effect.addFinalizer(() => runtime.applyConfig(null));
  return runtime;
});

export const layer = Layer.effect(CloudManagedEndpointRuntime, make);
