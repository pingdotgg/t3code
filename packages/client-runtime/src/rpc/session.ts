import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import {
  applyServerProviderCheckStamps,
  applyServerProviderDeltas,
  applyUsageLimitSourceCheckStamps,
  expandSnapshotUnchangedConfig,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  serverConfigSnapshotDigest,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
  WsRpcGroup,
  WsSubscribeServerConfigRpc,
  WS_METHODS,
} from "@t3tools/contracts";
import { KEYBINDINGS_DEFAULTS_DIGEST } from "@t3tools/shared/keybindings";
import {
  DEFAULT_SOCKET_ACK_WINDOW,
  joinSocketFrameParts,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_BYTE_WINDOWED_STREAMS,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { makeWsRpcProtocolClient, PING_TIMEOUT, type WsRpcProtocolClient } from "./protocol.ts";
import { NETWORK_BLOCKING_HINT, UNRESPONSIVE_HOST_HINT } from "../errors/network.ts";
import type {
  ConnectionAttemptError,
  ConnectionTarget,
  ConnectionTransientError,
  PreparedConnection,
} from "../connection/model.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError as ConnectionTransientErrorClass,
} from "../connection/model.ts";
import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "../state/serverConfigProjection.ts";
import { environmentMismatchError } from "../connection/errors.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import { recordServerClock } from "../clock.ts";
import * as Persistence from "../platform/persistence.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";
const DEFAULT_PING_INTERVAL = Duration.seconds(5);
const MAX_PING_REPLY_GRACE_NANOS = Duration.toNanosUnsafe("5 seconds");
const MIN_COALESCED_PING_IDLE_NANOS = Duration.toNanosUnsafe("1 second");
const CLIENT_PING_FRAME = '{"_tag":"Ping"}';

const minBigInt = (a: bigint, b: bigint) => (a < b ? a : b);
const maxBigInt = (a: bigint, b: bigint) => (a > b ? a : b);

/** Sockets of one client; a due ping lets the others ping early so the radio wakes once. */
type PingCohort = Set<() => void>;

function resolveAckWindow(advertised: number | undefined): number {
  if (advertised === undefined) return 1;
  return Math.max(1, Math.min(Math.floor(advertised), DEFAULT_SOCKET_ACK_WINDOW));
}

function withIdleOnlyClientPings(
  socket: Socket.Socket,
  clock: Clock.Clock,
  options: {
    readonly pingInterval: Duration.Duration;
    readonly pingTimeout: Duration.Duration;
    readonly onPingTimeout: () => void;
    readonly pingCohort: PingCohort;
  },
): Socket.Socket {
  const intervalMillis = Duration.toMillis(options.pingInterval);
  const timeoutMillis = Duration.toMillis(options.pingTimeout);
  if (!Number.isFinite(intervalMillis) || intervalMillis <= 0 || !Number.isFinite(timeoutMillis)) {
    return socket;
  }
  const intervalNanos = Duration.toNanosUnsafe(options.pingInterval);
  const timeoutNanos = Duration.toNanosUnsafe(options.pingTimeout);
  // A delayed first tick still needs time for a reply, but a longer idle interval
  // must not extend the 15s silence deadline by another full interval after sleep.
  const probeReplyWindowNanos = minBigInt(intervalNanos, MAX_PING_REPLY_GRACE_NANOS);
  // Sockets that just received a frame stay quiet while other idle sockets share the burst.
  const minCoalescedIdleNanos = minBigInt(intervalNanos / 4n, MIN_COALESCED_PING_IDLE_NANOS);
  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      type PullResult = Effect.Success<typeof reader.pull>;
      type PullError = Effect.Error<typeof reader.pull>;
      let lastInboundNanos = clock.monotonicTimeNanosUnsafe();
      let firstPingSentNanos: bigint | undefined;
      let lastPingSentNanos: bigint | undefined;
      let closed = false;
      let coalescedPingRequested = false;
      let pingWakeup: ((effect: Effect.Effect<void>) => void) | undefined;
      let readyBatch: PullResult | undefined;
      let terminalEffect: Effect.Effect<never, PullError> | undefined;
      let consumerWaiter: ((effect: Effect.Effect<PullResult, PullError>) => void) | undefined;
      let demandWaiter: ((effect: Effect.Effect<void>) => void) | undefined;

      const pingCohort = options.pingCohort;
      const wakeForCoalescedPing = () => {
        if (closed) return;
        coalescedPingRequested = true;
        if (pingWakeup === undefined) return;
        const wake = pingWakeup;
        pingWakeup = undefined;
        wake(Effect.void);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => pingCohort.add(wakeForCoalescedPing)),
        () => Effect.sync(() => pingCohort.delete(wakeForCoalescedPing)),
      );

      const waitForCoalescedPing = Effect.callback<void>((resume) => {
        if (coalescedPingRequested || closed) return resume(Effect.void);
        pingWakeup = resume;
        return Effect.sync(() => {
          if (pingWakeup === resume) pingWakeup = undefined;
        });
      });

      const sleepForPing = (delayNanos: bigint) =>
        Effect.raceFirst(Effect.sleep(Duration.nanos(delayNanos)), waitForCoalescedPing);

      // Only a due ping wakes the cohort, so early pings never cascade.
      const sendPing = (now: bigint, due: boolean) => {
        lastPingSentNanos = now;
        if (due) {
          for (const wake of pingCohort) {
            if (wake !== wakeForCoalescedPing) wake();
          }
        }
        return writer.write(CLIENT_PING_FRAME).pipe(Effect.ignore);
      };

      const wakeDemand = () => {
        if (demandWaiter === undefined) return;
        const wake = demandWaiter;
        demandWaiter = undefined;
        wake(Effect.void);
      };

      const failPull = (effect: Effect.Effect<never, PullError>) => {
        terminalEffect ??= effect;
        if (consumerWaiter !== undefined) {
          const resume = consumerWaiter;
          consumerWaiter = undefined;
          resume(terminalEffect);
        }
      };

      const waitForDemand = Effect.callback<void>((resume) => {
        if (readyBatch === undefined || closed) return resume(Effect.void);
        demandWaiter = resume;
        return Effect.sync(() => {
          if (demandWaiter === resume) demandWaiter = undefined;
        });
      });

      const pullExit = Effect.exit(reader.pull);
      const readerPump = Effect.gen(function* () {
        for (;;) {
          if (closed) return;
          const exit = yield* pullExit;
          if (Exit.isFailure(exit)) {
            closed = true;
            if (!Cause.hasInterruptsOnly(exit.cause)) {
              failPull(Effect.failCause(exit.cause));
            }
            return;
          }
          if (closed) return;
          lastInboundNanos = clock.monotonicTimeNanosUnsafe();
          firstPingSentNanos = undefined;
          lastPingSentNanos = undefined;
          if (consumerWaiter !== undefined) {
            const resume = consumerWaiter;
            consumerWaiter = undefined;
            resume(Effect.succeed(exit.value));
            continue;
          }
          readyBatch = exit.value;
          yield* waitForDemand;
        }
      });

      const pumpFiber = yield* Effect.forkScoped(readerPump);

      // Only arm ping timeout once a Ping frame is actually sent, so suppressed
      // ticks or background-tab timer throttling never time out an unprobed socket.
      const pingLoop = Effect.gen(function* () {
        while (!closed) {
          const now = clock.monotonicTimeNanosUnsafe();
          const coalesced = coalescedPingRequested;
          coalescedPingRequested = false;
          if (firstPingSentNanos !== undefined) {
            const timeoutAt = maxBigInt(
              lastInboundNanos + timeoutNanos,
              firstPingSentNanos + probeReplyWindowNanos,
            );
            if (now >= timeoutAt) {
              closed = true;
              readyBatch = undefined;
              options.onPingTimeout();
              failPull(
                Effect.fail(
                  new Socket.SocketError({
                    reason: new Socket.SocketReadError({
                      cause: new Error("ping timeout"),
                    }),
                  }),
                ),
              );
              wakeDemand();
              yield* Fiber.interrupt(pumpFiber);
              return;
            }
            const lastPingAt = lastPingSentNanos ?? firstPingSentNanos;
            const nextPingAt = lastPingAt + intervalNanos;
            const due = now >= nextPingAt;
            if (due || (coalesced && now - lastPingAt >= minCoalescedIdleNanos)) {
              yield* sendPing(now, due);
              continue;
            }
            yield* sleepForPing(minBigInt(timeoutAt, nextPingAt) - now);
            continue;
          }

          const nextPingAt = lastInboundNanos + intervalNanos;
          const due = now >= nextPingAt;
          if (due || (coalesced && now - lastInboundNanos >= minCoalescedIdleNanos)) {
            firstPingSentNanos = now;
            yield* sendPing(now, due);
            continue;
          }
          yield* sleepForPing(nextPingAt - now);
        }
      });

      yield* Effect.forkScoped(pingLoop);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
          wakeDemand();
        }),
      );

      return {
        upgrade: reader.upgrade,
        pull: Effect.callback<PullResult, PullError>((resume) => {
          if (readyBatch !== undefined) {
            const batch = readyBatch;
            readyBatch = undefined;
            wakeDemand();
            return resume(Effect.succeed(batch));
          }
          if (terminalEffect !== undefined) {
            return resume(terminalEffect);
          }
          consumerWaiter = resume;
          return Effect.sync(() => {
            if (consumerWaiter === resume) consumerWaiter = undefined;
          });
        }),
      };
    }),
    writer: socket.writer,
  });
}

// A replacement can be in use before the old probe answers. Only reads made
// before the last missed probe need to refresh, even across overlapping moves.
interface QuerySession {
  readonly id: number;
  readonly revision?: SubscriptionRef.SubscriptionRef<number>;
  readonly position: number;
}

const querySessions = new WeakMap<RpcSession, QuerySession>();
const retiringSessions = new WeakSet<RpcSession>();
let nextQuerySession = 0;

export function querySession(session: RpcSession): QuerySession {
  const existing = querySessions.get(session);
  if (existing) return existing;
  const current = { id: ++nextQuerySession, position: 0 };
  querySessions.set(session, current);
  return current;
}

export function continueQueries(previous: RpcSession, next: RpcSession) {
  const current = querySession(previous);
  if (!current.revision || previous.isDisconnected?.()) return;
  retiringSessions.add(previous);
  const position = current.position + 1;
  querySessions.set(next, { ...current, position });
  return SubscriptionRef.update(current.revision, (last) => Math.max(last, position));
}

export function isRetiring(session: RpcSession) {
  return retiringSessions.has(session) || session.isDisconnected?.() === true;
}

export const streamCommandMethods = [
  WS_METHODS.chatGptHandoffSubscribe,
  WS_METHODS.cloudInstallRelayClient,
  WS_METHODS.serverUpdateServerWithProgress,
  WS_METHODS.gitRunStackedAction,
] as const;
const commands: ReadonlySet<string> = new Set(streamCommandMethods);
const subscriptions: ReadonlySet<string> = new Set(
  [...WsRpcGroup.requests.values()]
    .filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema) && !commands.has(rpc._tag))
    .map((rpc) => rpc._tag),
);

export interface RpcSession {
  readonly client: WsRpcProtocolClient;
  readonly initialConfig: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly subscribeServerConfig: (
    input?: ServerConfigSubscriptionInput,
  ) => ServerConfigSubscription;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  /** Frames received so far: proof the socket is alive that needs no reply. */
  readonly inboundFrames: Effect.Effect<number>;
  /** Whether a request went out after the last frame came in. */
  readonly awaitingReply: Effect.Effect<boolean>;
  /** Wakes the supervisor on the first request after a frame, including one already sent. */
  readonly awaitRequest?: Effect.Effect<void>;
  /** Unlike the liveness latch, unrelated inbound frames do not complete a request. */
  readonly awaitIdle?: Effect.Effect<void>;
  readonly isDisconnected?: () => boolean;
  readonly closed: Effect.Effect<never, ConnectionAttemptError>;
}

export interface RpcSessionOptions {
  readonly omitKeybindings?: boolean;
  readonly keybindingsOverridesOnly?: boolean;
  readonly sparseSettings?: boolean;
  readonly environmentThemes?: boolean | ((target: ConnectionTarget) => boolean);
  readonly usageLimitSources?: boolean;
  readonly hostPressure?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly providerCatalogDigests?: boolean;
  readonly providerStatusDeltas?: boolean;
  readonly modelCapabilityProfiles?: boolean;
  readonly pingInterval?: Duration.Input;
  readonly onInitialConfig?: () => void;
}

export type ServerConfigSubscriptionDefaults = Omit<
  RpcSessionOptions,
  "pingInterval" | "onInitialConfig"
>;

/** Config subscription options the connection's sessions were opened with. */
export const ServerConfigSubscription = Context.Reference<ServerConfigSubscriptionDefaults>(
  "@t3tools/client-runtime/rpc/session/ServerConfigSubscription",
  { defaultValue: () => ({}) },
);

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
      onOpen?: Effect.Effect<void>,
    ) => Effect.Effect<RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@t3tools/client-runtime/rpc/session/RpcSessionFactory") {}

type InitialConfigError = Effect.Error<
  ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverGetConfig]>
>;
type ProbeError = Effect.Error<ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverProbe]>>;
type ServerConfigSubscriptionError =
  | Rpc.ErrorExit<typeof WsSubscribeServerConfigRpc>
  | RpcClientError.RpcClientError;
type ServerConfigSubscription = Stream.Stream<
  ServerConfigStreamEvent,
  ServerConfigSubscriptionError
>;
type ServerConfigSubscriptionInput = Parameters<
  WsRpcProtocolClient[typeof WS_METHODS.subscribeServerConfig]
>[0];
type EnvironmentThemesUpdatedEvent = Extract<
  ServerConfigStreamEvent,
  { readonly type: "environmentThemesUpdated" }
>;
type UsageLimitSourcesUpdatedEvent = Extract<
  ServerConfigStreamEvent,
  { readonly type: "usageLimitSourcesUpdated" }
>;
type HostPressureUpdatedEvent = Extract<
  ServerConfigStreamEvent,
  { readonly type: "hostPressureUpdated" }
>;

interface ServerConfigReplayState {
  readonly projection: ServerConfigProjection;
  readonly revision: number;
  readonly themesEvent: EnvironmentThemesUpdatedEvent | undefined;
  readonly sourcesEvent: UsageLimitSourcesUpdatedEvent | undefined;
  readonly pressureEvent: HostPressureUpdatedEvent | undefined;
}

interface BufferedServerConfigEvent {
  readonly event: ServerConfigStreamEvent;
  readonly replay: ServerConfigReplayState;
  readonly revision: number;
}

function serverConfigReplayEvents(
  state: ServerConfigReplayState,
): ReadonlyArray<ServerConfigStreamEvent> {
  const snapshot = {
    version: 1 as const,
    type: "snapshot" as const,
    config: withoutEnvironmentThemes(state.projection.config),
  };
  return [
    snapshot,
    ...(state.themesEvent === undefined ? [] : [state.themesEvent]),
    ...(state.sourcesEvent === undefined ? [] : [state.sourcesEvent]),
    ...(state.pressureEvent === undefined ? [] : [state.pressureEvent]),
  ];
}

const isSocketErrorReason = Schema.is(Socket.SocketErrorReason);
const PING_TIMEOUT_DURATION = Duration.fromInputUnsafe(PING_TIMEOUT);
const PING_TIMEOUT_SECONDS = Duration.toSeconds(PING_TIMEOUT);

function mapSessionRpcError(
  error: InitialConfigError | ProbeError | ServerConfigSubscriptionError | ConnectionAttemptError,
  via: "relay" | "direct",
  socketFailure: () => ConnectionTransientError,
): ConnectionAttemptError {
  switch (error._tag) {
    case "ConnectionBlockedError":
    case "ConnectionTransientError":
      return error;
    case "EnvironmentAuthorizationError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: error.message,
        hop: "server",
        via,
      });
    case "KeybindingsConfigParseError":
    case "ServerSettingsError":
      return new ConnectionTransientErrorClass({
        reason: "remote-unavailable",
        detail: error.message,
        hop: "server",
        via,
      });
    case "RpcClientError":
      if (error.reason._tag === "SocketOpenError" && error.reason.kind === "Timeout") {
        return new ConnectionTransientErrorClass({ ...socketFailure(), reason: "timeout" });
      }
      return isSocketErrorReason(error.reason)
        ? socketFailure()
        : new ConnectionTransientErrorClass({
            reason: "transport",
            detail: error.message,
            ...socketFailureLocation(via),
          });
  }
}

/** Over T3 Connect the relay already reached the host, so a socket that drops failed between this device and the tunnel. */
function socketFailureLocation(via: "relay" | "direct") {
  return { hop: via === "relay" ? "tunnel" : "server", via } as const;
}

/** @public */
export const make = Effect.fn("RpcSessionFactory.make")(function* (
  options: RpcSessionOptions = {},
) {
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  const cacheStore = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
  const keybindingsOverridesOnly =
    options.omitKeybindings !== true && options.keybindingsOverridesOnly === true;
  const serverConfigInputFor = (target: ConnectionTarget): ServerConfigSubscriptionInput => {
    const environmentThemes =
      typeof options.environmentThemes === "function"
        ? options.environmentThemes(target)
        : options.environmentThemes === true;
    return {
      ...(options.omitKeybindings === true ? { omitKeybindings: true } : {}),
      ...(keybindingsOverridesOnly ? { keybindingsOverridesOnly: true } : {}),
      ...(options.sparseSettings === true ? { sparseSettings: true } : {}),
      ...(environmentThemes ? { environmentThemes: true } : {}),
      ...(options.usageLimitSources === true ? { usageLimitSources: true } : {}),
      ...(options.hostPressure === true ? { hostPressure: true } : {}),
      ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
      ...(options.providerCatalogsOnDemand === true ? { providerCatalogsOnDemand: true } : {}),
      ...(options.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
      ...(options.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
      ...(options.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
    };
  };
  // Config state merges fetched snapshots, discovery deltas, and check-stamp deltas back in,
  // so no subscriber needs them broadcast. An explicit `false` opts a subscriber out.
  const withSessionConfigDefaults = (
    input: ServerConfigSubscriptionInput,
  ): ServerConfigSubscriptionInput => ({
    ...input,
    discoveryDeltas: input.discoveryDeltas ?? true,
    checkStampDeltas: input.checkStampDeltas ?? true,
  });
  const withWireSubscriptionDefaults = (input: ServerConfigSubscriptionInput) => ({
    ...input,
    workspaceSnapshotsOnDemand: true,
    ...(input.omitKeybindings !== true &&
    input.keybindingsOverridesOnly === true &&
    input.keybindingsDefaultsDigest === undefined
      ? { keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST }
      : {}),
    ...(input.sparseSettings === true && input.settingsDefaultsDigest === undefined
      ? { settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST }
      : {}),
  });
  const normalizedSubscriptionInput = (input: ServerConfigSubscriptionInput) =>
    withWireSubscriptionDefaults(withSessionConfigDefaults(input));
  const pingInterval =
    options.pingInterval === undefined
      ? DEFAULT_PING_INTERVAL
      : Duration.fromInputUnsafe(options.pingInterval);
  const pingCohort: PingCohort = new Set();
  const withoutDeltaOptions = (
    input: ServerConfigSubscriptionInput,
  ): ServerConfigSubscriptionInput => {
    const {
      providerStatusDeltas: _deltas,
      checkStampDeltas: _checkStamps,
      knownConfigDigest: _knownConfigDigest,
      ...rest
    } = input;
    return rest;
  };

  const connect = Effect.fnUntraced(function* (
    connection: PreparedConnection,
    onOpen = Effect.void,
  ) {
    const serverConfigInput = serverConfigInputFor(connection.target);
    const skippedDiscovery =
      connection.socketHeaders !== undefined && connection.httpAuthorization?._tag === "Dpop";
    const sessionWireSubscriptionInput = normalizedSubscriptionInput(serverConfigInput);
    const cachedConfigFiber = Option.isSome(cacheStore)
      ? yield* cacheStore.value.loadServerConfig(connection.environmentId).pipe(
          Effect.map((loaded) =>
            Option.filter(
              loaded,
              (config) => config.environment.environmentId === connection.environmentId,
            ),
          ),
          Effect.catch(() => Effect.succeedNone),
          Effect.forkScoped({ startImmediately: true }),
        )
      : undefined;
    const via = connection.target._tag === "RelayConnectionTarget" ? "relay" : "direct";
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": connection.environmentId,
    });

    const connected = yield* Deferred.make<void>();
    const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
    let pingTimedOut = false;
    const socketFailure = () =>
      new ConnectionTransientErrorClass({
        reason: "transport",
        // The network hint only fits a socket that never opened. Once it
        // opened, the path worked, and a host that goes quiet is more
        // often overloaded or asleep than blocked.
        ...(!Deferred.isDoneUnsafe(connected)
          ? translatableDetail(
              msg`${{ host: connection.label }} could not establish a WebSocket connection.`,
              ...(via === "relay" ? [NETWORK_BLOCKING_HINT] : []),
            )
          : pingTimedOut
            ? translatableDetail(
                msg`${{ host: connection.label }} stopped responding for ${{ seconds: String(PING_TIMEOUT_SECONDS) }}s.`,
                UNRESPONSIVE_HOST_HINT,
              )
            : translatableDetail(msg`${{ host: connection.label }} disconnected.`)),
        ...socketFailureLocation(via),
      });
    const mapRpcError = (error: Parameters<typeof mapSessionRpcError>[0]) =>
      mapSessionRpcError(error, via, socketFailure);
    let effectiveAckWindow = resolveAckWindow(connection.descriptor?.capabilities.wsAckWindow);
    const byteWindowedRequests = new Set<string>();
    const ackedChunksByRequest = new Map<string, number>();
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: onOpen.pipe(Effect.andThen(Deferred.succeed(connected, undefined)), Effect.asVoid),
      onDisconnect: Effect.suspend(() => {
        byteWindowedRequests.clear();
        ackedChunksByRequest.clear();
        return Deferred.fail(disconnected, socketFailure());
      }).pipe(Effect.asVoid),
    });
    // The protocol never reopens its socket, so every frame counted here came
    // from this session's one socket.
    let inboundFrames = 0;
    const awaitingReply = yield* Latch.make();
    const idle = yield* Latch.make(true);
    let transportEnded = false;
    const requests = new Set<string>();
    const finishRequest = (id: string) => {
      if (requests.delete(id) && requests.size === 0) idle.openUnsafe();
      byteWindowedRequests.delete(id);
      ackedChunksByRequest.delete(id);
    };
    const countingWebSocketConstructor: typeof webSocketConstructor = (url, options) => {
      const socket = webSocketConstructor(url, options);
      socket.addEventListener("close", () => {
        transportEnded = true;
      });
      socket.addEventListener("message", () => {
        inboundFrames += 1;
        awaitingReply.closeUnsafe();
      });
      return socket;
    };
    const socketUrl = new URL(connection.socketUrl);
    socketUrl.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
    socketUrl.searchParams.set(SOCKET_ACK_WINDOW_QUERY_PARAM, String(DEFAULT_SOCKET_ACK_WINDOW));
    const layerSocket = Layer.effect(
      Socket.Socket,
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const socket = joinSocketFrameParts(yield* Effect.service(Socket.Socket));
        return withIdleOnlyClientPings(socket, clock, {
          pingInterval,
          pingTimeout: PING_TIMEOUT_DURATION,
          onPingTimeout: () => {
            pingTimedOut = true;
          },
          pingCohort,
        });
      }),
    ).pipe(
      Layer.provide(
        Socket.layerWebSocket(socketUrl.toString(), {
          openTimeout: SOCKET_OPEN_TIMEOUT,
          ...(connection.socketHeaders ? { headers: connection.socketHeaders } : {}),
        }),
      ),
      Layer.provide(Layer.succeed(Socket.WebSocketConstructor, countingWebSocketConstructor)),
    );
    const layerProtocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        // Owned by withIdleOnlyClientPings so idle suppression never arms a stale timeout.
        pingInterval: Duration.infinity,
        pingTimeout: Duration.infinity,
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }).pipe(
        // Teardown sends an interrupt per open stream, and a write to a closed
        // socket waits out the client's 1s interrupt timeout before reconnecting.
        // Requests still go through, so they fail with the protocol error.
        Effect.map((protocol) => ({
          ...protocol,
          run: (clientId, handle) =>
            protocol.run(clientId, (message) =>
              Effect.suspend(() => {
                if (message._tag === "Chunk") {
                  const id = String(message.requestId);
                  if (!byteWindowedRequests.has(id) && !ackedChunksByRequest.has(id)) {
                    ackedChunksByRequest.set(id, 0);
                  }
                } else if (message._tag === "Exit") {
                  // Hand off the final reply before closing an otherwise idle socket.
                  return handle(message).pipe(
                    Effect.tap(() => Effect.sync(() => finishRequest(String(message.requestId)))),
                  );
                } else if (message._tag === "Defect" || message._tag === "ClientProtocolError") {
                  // A failed transport is not idle. Let the disconnect end the lease.
                  transportEnded = true;
                  requests.clear();
                  byteWindowedRequests.clear();
                  ackedChunksByRequest.clear();
                }
                return handle(message);
              }),
            ),
          send: (clientId, request, transferables) =>
            Effect.suspend(() => {
              if (request._tag === "Request") {
                awaitingReply.openUnsafe();
                const id = String(request.id);
                if (!subscriptions.has(request.tag)) {
                  requests.add(id);
                  idle.closeUnsafe();
                }
                if (SOCKET_BYTE_WINDOWED_STREAMS.has(request.tag)) {
                  byteWindowedRequests.add(id);
                }
                return protocol.send(clientId, request, transferables).pipe(
                  Effect.onError(() =>
                    Effect.sync(() => {
                      finishRequest(id);
                    }),
                  ),
                );
              }
              if (request._tag === "Interrupt") {
                const id = String(request.requestId);
                finishRequest(id);
              }
              if (Deferred.isDoneUnsafe(disconnected)) {
                return Effect.void;
              }
              if (request._tag === "Ack") {
                const id = String(request.requestId);
                if (byteWindowedRequests.has(id)) {
                  return protocol.send(clientId, request, transferables);
                }
                if (effectiveAckWindow <= 1) {
                  if (ackedChunksByRequest.has(id)) {
                    ackedChunksByRequest.set(id, 0);
                  }
                  return protocol.send(clientId, request, transferables);
                }
                const ackedChunks = ackedChunksByRequest.get(id);
                if (ackedChunks === undefined) {
                  return Effect.void;
                }
                const nextAckedChunks = ackedChunks + 1;
                if (nextAckedChunks < effectiveAckWindow) {
                  ackedChunksByRequest.set(id, nextAckedChunks);
                  return Effect.void;
                }
                ackedChunksByRequest.set(id, 0);
              }
              return protocol.send(clientId, request, transferables);
            }),
        })),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerSocket,
          RpcSerialization.layerJson,
          Layer.succeed(RpcClient.ConnectionHooks, hooks),
        ),
      ),
    );
    const protocolContext = yield* Layer.build(layerProtocol).pipe(
      Effect.withSpan("environment.websocket.connect"),
    );
    // Building the protocol only starts the socket; this span times the
    // handshake up to the first open, without making `connect` wait for it.
    yield* Deferred.await(connected).pipe(
      Effect.raceFirst(Deferred.await(disconnected)),
      Effect.withSpan("environment.websocket.open"),
      Effect.ignore,
      Effect.forkScoped,
    );
    const protocolClient = yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocolContext));
    const initialConfigDeferred = yield* Deferred.make<ServerConfig>();
    const serverConfigExit = yield* Deferred.make<
      void,
      ServerConfigSubscriptionError | ConnectionAttemptError
    >();
    const configSubscriptionClosed = yield* Deferred.make<never, ConnectionAttemptError>();
    const serverConfigState = yield* Ref.make(Option.none<ServerConfigReplayState>());
    const serverConfigUpdates = yield* PubSub.sliding<BufferedServerConfigEvent>(64);
    const configSubscriptionEndedError = new ConnectionTransientErrorClass({
      reason: "remote-unavailable",
      detail: `${connection.label} config subscription ended.`,
    });
    // An interrupt while the session is not closing came from the server; it ends the subscription.
    let closingSession = false;
    let configRequestedAtMs = yield* Clock.currentTimeMillis;
    const openResolvedServerConfigStream = (
      input: ServerConfigSubscriptionInput,
      baselineConfig?: ServerConfig,
    ): ServerConfigSubscription => {
      // Expand compact snapshots, keybindings, profiles, and settings first, then resolve
      // provider and check-stamp deltas against this stream's own settings, provider, and
      // usage-limit baselines so fetched catalogs never leak back in. A delta with no baseline
      // entry recovers once on the same socket with a full subscription without delta flags.
      const resolvedInput = withSessionConfigDefaults(input);
      const subscribeOnce = (
        requestInput: ServerConfigSubscriptionInput,
        canFallbackToFull: boolean,
        unchangedBaseline: ServerConfig | undefined,
      ): ServerConfigSubscription =>
        Stream.unwrap(
          Effect.sync(() => {
            let wireProviders: ReadonlyArray<ServerProvider> = [];
            let wireSettings: ServerConfig["settings"] | undefined;
            let wireUsageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
            let needsFullFallback = false;
            const resolved = protocolClient[WS_METHODS.subscribeServerConfig](
              withWireSubscriptionDefaults(requestInput),
            ).pipe(
              Stream.map((wireEvent): ServerConfigStreamEvent | null => {
                if (wireEvent.type === "snapshotUnchanged") {
                  // An upgrade without discovery needs the live host's ID. Older servers
                  // omit it from this reply, so request the full config on the same socket.
                  if (
                    unchangedBaseline === undefined ||
                    (skippedDiscovery && wireEvent.environmentId !== connection.environmentId)
                  ) {
                    if (canFallbackToFull) {
                      needsFullFallback = true;
                      return null;
                    }
                    return wireEvent;
                  }
                  const reconstructed = expandSnapshotUnchangedConfig(unchangedBaseline, wireEvent);
                  wireProviders = reconstructed.providers;
                  wireSettings = reconstructed.settings;
                  return {
                    version: 1 as const,
                    type: "snapshot" as const,
                    config: reconstructed,
                  };
                }
                const expanded = expandServerConfigStreamEvent(
                  wireEvent,
                  wireSettings === undefined ? undefined : { settings: wireSettings },
                );
                if (expanded.type === "snapshot") {
                  wireProviders = expanded.config.providers;
                  wireSettings = expanded.config.settings;
                  return expanded;
                }
                if (expanded.type === "settingsUpdated") {
                  wireSettings = expanded.payload.settings;
                  return expanded;
                }
                if (expanded.type === "providerStatuses") {
                  wireProviders = expanded.payload.providers;
                  return expanded;
                }
                if (expanded.type === "usageLimitSourcesUpdated") {
                  wireUsageLimitSources = expanded.payload.sources;
                  return expanded;
                }
                if (expanded.type === "providerStatusDeltas") {
                  const rebuilt = applyServerProviderDeltas(
                    wireProviders,
                    expanded.payload.providers,
                  );
                  if (canFallbackToFull && rebuilt.length < expanded.payload.providers.length) {
                    needsFullFallback = true;
                    return null;
                  }
                  wireProviders = rebuilt;
                  return {
                    version: 1,
                    type: "providerStatuses",
                    payload: { providers: rebuilt },
                  };
                }
                if (expanded.type === "checkStampsUpdated") {
                  const providerStamps = expanded.payload.providers;
                  if (providerStamps !== undefined && providerStamps.length > 0) {
                    const knownProviders = new Set(
                      wireProviders.map((provider) => provider.instanceId),
                    );
                    if (
                      canFallbackToFull &&
                      providerStamps.some((stamp) => !knownProviders.has(stamp.instanceId))
                    ) {
                      needsFullFallback = true;
                      return null;
                    }
                    wireProviders = applyServerProviderCheckStamps(wireProviders, providerStamps);
                  }
                  const sourceStamps = expanded.payload.usageLimitSources;
                  if (sourceStamps !== undefined && sourceStamps.length > 0) {
                    const knownSources =
                      wireUsageLimitSources === undefined
                        ? null
                        : new Set(wireUsageLimitSources.map((source) => source.id));
                    if (
                      canFallbackToFull &&
                      (knownSources === null ||
                        sourceStamps.some((stamp) => !knownSources.has(stamp.id)))
                    ) {
                      needsFullFallback = true;
                      return null;
                    }
                    if (wireUsageLimitSources !== undefined) {
                      wireUsageLimitSources = applyUsageLimitSourceCheckStamps(
                        wireUsageLimitSources,
                        sourceStamps,
                      );
                    }
                  }
                  return expanded;
                }
                return expanded;
              }),
              Stream.takeWhile((event): event is ServerConfigStreamEvent => event !== null),
            );
            return Stream.concat(
              resolved,
              Stream.suspend(() =>
                needsFullFallback
                  ? subscribeOnce(withoutDeltaOptions(requestInput), false, undefined)
                  : Stream.empty,
              ),
            );
          }),
        );
      return subscribeOnce(
        resolvedInput,
        resolvedInput.providerStatusDeltas === true ||
          resolvedInput.checkStampDeltas === true ||
          resolvedInput.knownConfigDigest !== undefined,
        baselineConfig,
      );
    };
    const serverConfigSource = Stream.unwrap(
      Effect.gen(function* () {
        const cachedConfig =
          cachedConfigFiber === undefined
            ? Option.none<ServerConfig>()
            : yield* Fiber.join(cachedConfigFiber);
        const baselineConfig = Option.getOrUndefined(cachedConfig);
        configRequestedAtMs = yield* Clock.currentTimeMillis;
        const initialInput: ServerConfigSubscriptionInput =
          baselineConfig === undefined
            ? serverConfigInput
            : {
                ...serverConfigInput,
                knownConfigDigest: serverConfigSnapshotDigest(baselineConfig),
              };
        return openResolvedServerConfigStream(initialInput, baselineConfig);
      }),
    ).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const isInitialConfig =
            event.type === "snapshot" && !Deferred.isDoneUnsafe(initialConfigDeferred);
          if (event.type === "snapshot") {
            const descriptor = event.config.environment;
            if (descriptor.environmentId !== connection.environmentId) {
              return yield* environmentMismatchError({
                expected: connection.environmentId,
                actual: descriptor.environmentId,
              });
            }
            if (skippedDiscovery) {
              const incompatible = orchestrationProtocolCompatibilityError(descriptor);
              if (incompatible) return yield* incompatible;
            }
          }
          if (isInitialConfig) {
            effectiveAckWindow = resolveAckWindow(
              event.config.environment.capabilities.wsAckWindow,
            );
            options.onInitialConfig?.();
          }
          const buffered = yield* Ref.modify(serverConfigState, (current) => {
            const projection = applyServerConfigProjection(
              Option.map(current, (state) => state.projection),
              event,
            );
            if (Option.isNone(projection)) {
              return [Option.none<BufferedServerConfigEvent>(), current] as const;
            }
            const previous = Option.getOrUndefined(current);
            const next = {
              projection: projection.value,
              revision: Option.match(current, {
                onNone: () => 1,
                onSome: (state) => state.revision + 1,
              }),
              themesEvent:
                event.type === "environmentThemesUpdated" ? event : previous?.themesEvent,
              sourcesEvent:
                event.type === "usageLimitSourcesUpdated"
                  ? event
                  : event.type === "checkStampsUpdated" &&
                      event.payload.usageLimitSources !== undefined &&
                      previous?.sourcesEvent !== undefined
                    ? {
                        version: 1 as const,
                        type: "usageLimitSourcesUpdated" as const,
                        payload: { sources: projection.value.config.usageLimitSources ?? [] },
                      }
                    : previous?.sourcesEvent,
              pressureEvent: event.type === "hostPressureUpdated" ? event : previous?.pressureEvent,
            } satisfies ServerConfigReplayState;
            return [
              Option.some({ event, replay: next, revision: next.revision }),
              Option.some(next),
            ] as const;
          });
          // Config subscribers wait for readiness and replay the first snapshot from the ref.
          if (!isInitialConfig && Option.isSome(buffered)) {
            yield* PubSub.publish(serverConfigUpdates, buffered.value);
          }
          if (event.type === "snapshot") {
            // Later snapshots may repeat the first one's serverTime. Record
            // before readiness so the first timers already use its clock.
            if (isInitialConfig) {
              const { serverTime } = event.config;
              recordServerClock(connection.environmentId, {
                serverTimeMs: serverTime === undefined ? undefined : Date.parse(serverTime),
                requestedAtMs: configRequestedAtMs,
                receivedAtMs: yield* Clock.currentTimeMillis,
              });
            }
            yield* Deferred.succeed(initialConfigDeferred, event.config);
          }
        }),
      ),
      // An unreadable first snapshot means the versions are incompatible. A later
      // unreadable update ends the session, and the reconnect's snapshot decides.
      Effect.catchDefect((defect) =>
        Schema.isSchemaError(defect)
          ? Effect.logWarning("Server configuration failed to decode.", {
              environmentId: connection.environmentId,
              issue: defect.message,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  Deferred.isDoneUnsafe(initialConfigDeferred)
                    ? new ConnectionTransientErrorClass({
                        reason: "remote-unavailable",
                        ...translatableDetail(
                          msg`${{ host: connection.label }} sent a server configuration update this client could not read.`,
                        ),
                        hop: "server",
                        via,
                      })
                    : new ConnectionBlockedError({
                        reason: "unsupported",
                        ...translatableDetail(
                          msg`${{ host: connection.label }} sent an incompatible server configuration.`,
                          msg("Update the client and server to compatible versions."),
                        ),
                        hop: "server",
                        via,
                      }),
                ),
              ),
            )
          : Effect.die(defect),
      ),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) || (Cause.hasInterruptsOnly(exit.cause) && !closingSession)) {
          return Effect.all([
            Deferred.succeed(serverConfigExit, undefined),
            Deferred.fail(configSubscriptionClosed, configSubscriptionEndedError),
          ]).pipe(Effect.asVoid);
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.void;
        }
        return Effect.all([
          Deferred.failCause(serverConfigExit, exit.cause),
          Deferred.failCause(configSubscriptionClosed, Cause.map(exit.cause, mapRpcError)),
        ]).pipe(Effect.asVoid);
      }),
    );
    yield* serverConfigSource.pipe(Effect.forkScoped);
    // Finalizers run in reverse, so this is set before the fork above is interrupted.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closingSession = true;
      }),
    );
    const initialConfig = Effect.raceFirst(
      Deferred.await(initialConfigDeferred),
      Deferred.await(serverConfigExit).pipe(
        Effect.mapError(mapRpcError),
        Effect.flatMap(() => Effect.fail(configSubscriptionEndedError)),
      ),
    ).pipe(Effect.withSpan("environment.initialSync"));
    const serverConfigEvents = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(serverConfigUpdates);
        const snapshot = yield* Ref.get(serverConfigState);
        if (Option.isNone(snapshot)) {
          return Stream.empty;
        }
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter((buffered) => buffered.revision > snapshot.value.revision),
          Stream.mapAccum(
            () => snapshot.value.revision,
            (revision, buffered) => [
              buffered.revision,
              buffered.revision === revision + 1
                ? [buffered.event]
                : serverConfigReplayEvents(buffered.replay),
            ],
          ),
        );
        const terminal = Stream.fromEffect(Deferred.await(serverConfigExit)).pipe(Stream.drain);
        return Stream.concat(
          Stream.fromIterable(serverConfigReplayEvents(snapshot.value)),
          Stream.merge(updates, terminal, { haltStrategy: "either" }),
        );
      }),
    ).pipe(
      Stream.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Stream.failCause(
            Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)),
          );
        }
        // The supervisor keeps the original cause. Shared durable consumers
        // need a transport-shaped failure so they wait for its replacement.
        return Stream.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: `${connection.label} config subscription failed.`,
              cause,
            }),
          }),
        );
      }),
    );
    const validatedInitialConfig = initialConfig.pipe(
      Effect.mapError(
        (cause) =>
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: `${connection.label} config subscription failed.`,
              cause,
            }),
          }),
      ),
    );
    const subscribeServerConfig = (input: ServerConfigSubscriptionInput = serverConfigInput) => {
      const wireInput = normalizedSubscriptionInput(input);
      return Stream.unwrap(
        validatedInitialConfig.pipe(
          Effect.as(
            Equal.equals(wireInput, sessionWireSubscriptionInput)
              ? serverConfigEvents
              : openResolvedServerConfigStream(input),
          ),
        ),
      );
    };
    const probe = initialConfig.pipe(
      Effect.flatMap(() =>
        Effect.gen(function* () {
          const requestedAtMs = yield* Clock.currentTimeMillis;
          const result = yield* protocolClient[WS_METHODS.serverProbe]({}).pipe(
            Effect.mapError(mapRpcError),
          );
          if (result.serverTime !== undefined) {
            recordServerClock(connection.environmentId, {
              serverTimeMs: Date.parse(result.serverTime),
              requestedAtMs,
              receivedAtMs: yield* Clock.currentTimeMillis,
            });
          }
        }),
      ),
      Effect.withSpan("clientRuntime.connection.rpcSession.probe"),
    );

    const session = {
      client: protocolClient,
      initialConfig,
      subscribeServerConfig,
      ready: initialConfig.pipe(Effect.asVoid),
      probe,
      inboundFrames: Effect.sync(() => inboundFrames),
      awaitingReply: Effect.sync(() => awaitingReply.isOpen()),
      awaitRequest: awaitingReply.await,
      awaitIdle: idle.await,
      isDisconnected: () =>
        transportEnded ||
        Deferred.isDoneUnsafe(disconnected) ||
        Deferred.isDoneUnsafe(configSubscriptionClosed),
      // The config stream also fails on disconnect, and only it can report a decode failure.
      closed: Deferred.await(configSubscriptionClosed),
    } satisfies RpcSession;
    querySessions.set(session, {
      id: ++nextQuerySession,
      revision: yield* SubscriptionRef.make(0),
      position: 0,
    });
    return session;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = (options: RpcSessionOptions) => Layer.effect(RpcSessionFactory, make(options));
