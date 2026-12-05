import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WsSubscribeServerConfigRpc, WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import {
  joinSocketFrameParts,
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
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import {
  bootstrapFramePayloadsOf,
  gateSocketReader,
  makeBootstrapProtocolAdapter,
} from "./bootstrapProtocol.ts";
import { makeWsRpcProtocolClient, PING_TIMEOUT, type WsRpcProtocolClient } from "./protocol.ts";
import { NETWORK_BLOCKING_HINT, UNRESPONSIVE_HOST_HINT } from "../errors/network.ts";
import type {
  ConnectionAttemptError,
  ConnectionTransientError,
  PreparedConnection,
} from "../connection/model.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError as ConnectionTransientErrorClass,
} from "../connection/model.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "../state/serverConfigProjection.ts";
import { environmentMismatchError } from "../connection/errors.ts";
import * as Persistence from "../platform/persistence.ts";
import { recordServerClock } from "../clock.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";

/**
 * @public
 * Whether this platform's WebSocket can send headers on the upgrade. A browser's
 * cannot, so it authenticates with a ticket in the socket URL instead.
 */
export class WebSocketUpgradeHeaders extends Context.Reference<boolean>(
  "@t3tools/client-runtime/rpc/session/WebSocketUpgradeHeaders",
  { defaultValue: () => false },
) {}

/** A platform socket that keeps the HTTP status of a refused upgrade, which a browser's hides. */
export interface WebSocketWithUpgradeStatus extends Socket.WebSocketLike {
  readonly upgradeStatus?: number | undefined;
}

/**
 * @public
 * Told when a header-authorized socket passed validation, so a platform can open the same
 * socket before its app code loads at the next launch. `socketUrl` is the URL the socket used.
 */
export class HeaderSocketValidated extends Context.Reference<
  (input: {
    readonly prepared: PreparedConnection;
    readonly socketUrl: string;
  }) => Effect.Effect<void>
>("@t3tools/client-runtime/rpc/session/HeaderSocketValidated", {
  defaultValue: () => () => Effect.void,
}) {}

export interface CachedServerConfigEntry {
  readonly config: ServerConfig;
  readonly digest: string;
}

/**
 * @public
 * Optional persistence hook for `ServerConfig` + its server-issued `configDigest` across
 * cold reopens. Warm reconnects already reuse an in-memory cache inside `RpcSessionFactory`.
 */
export class ServerConfigDigestCache extends Context.Reference<{
  readonly getSync?: (environmentId: EnvironmentId) => CachedServerConfigEntry | undefined;
  readonly get?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<CachedServerConfigEntry>>;
  readonly set?: (
    environmentId: EnvironmentId,
    entry: CachedServerConfigEntry,
  ) => Effect.Effect<void>;
  readonly delete?: (environmentId: EnvironmentId) => Effect.Effect<void>;
}>("@t3tools/client-runtime/rpc/session/ServerConfigDigestCache", {
  defaultValue: () => ({}),
}) {}

/** @public The URL a session's socket dials for a prepared connection. */
export const sessionSocketUrl = (preparedSocketUrl: string) => {
  const url = new URL(preparedSocketUrl);
  url.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
  return url.toString();
};

const upgradeStatusOf = (socket: Socket.WebSocketLike | undefined) =>
  socket !== undefined && "upgradeStatus" in socket && typeof socket.upgradeStatus === "number"
    ? socket.upgradeStatus
    : undefined;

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
  readonly closed: Effect.Effect<never, ConnectionAttemptError>;
}

export interface RpcSessionOptions {
  readonly omitKeybindings?: boolean;
  readonly environmentThemes?: boolean;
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

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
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
  const externalDigestCache = yield* ServerConfigDigestCache;
  const cacheStore = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
  // In-memory digest cache for zero-I/O warm reconnects across sessions of the same environment.
  const memoryDigestCache = new Map<EnvironmentId, CachedServerConfigEntry>();
  const serverConfigInput: ServerConfigSubscriptionInput = {
    ...(options.omitKeybindings === true ? { omitKeybindings: true } : {}),
    ...(options.environmentThemes === true ? { environmentThemes: true } : {}),
    ...(options.usageLimitSources === true ? { usageLimitSources: true } : {}),
    ...(options.hostPressure === true ? { hostPressure: true } : {}),
    ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
    ...(options.providerCatalogsOnDemand === true ? { providerCatalogsOnDemand: true } : {}),
    ...(options.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
    ...(options.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
    ...(options.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
  };
  // Config state merges the snapshots it fetches back in, so no subscriber needs them broadcast.
  const onDemandSnapshots = (input: ServerConfigSubscriptionInput) => ({
    ...input,
    workspaceSnapshotsOnDemand: true,
  });

  const connect = Effect.fnUntraced(function* (connection: PreparedConnection) {
    const via = connection.target._tag === "RelayConnectionTarget" ? "relay" : "direct";
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": connection.environmentId,
    });

    const connected = yield* Deferred.make<void>();
    const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
    let pingTimedOut = false;
    let socket: Socket.WebSocketLike | undefined;
    // Only a header-authorized upgrade reports its status: the driver retries a refused one
    // with a ticket. A refused ticket stays a plain transport failure, as on the web.
    const refusedUpgrade = () => {
      const httpStatus =
        connection.socketHeaders === undefined || Deferred.isDoneUnsafe(connected)
          ? undefined
          : upgradeStatusOf(socket);
      return httpStatus === undefined ? {} : { httpStatus };
    };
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
        ...refusedUpgrade(),
      });
    const mapRpcError = (error: Parameters<typeof mapSessionRpcError>[0]) =>
      mapSessionRpcError(error, via, socketFailure);
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
      onDisconnect: Effect.suspend(() => Deferred.fail(disconnected, socketFailure())).pipe(
        Effect.asVoid,
      ),
    });
    // The protocol never reopens its socket, so every frame counted here came
    // from this session's one socket.
    let inboundFrames = 0;
    let awaitingReply = false;
    const readerReadyLatch = Latch.makeUnsafe(false);
    const socketCreated = Deferred.makeUnsafe<void>();
    let registerBootstrapFrames:
      | ((payloads: ReadonlyArray<string> | undefined) => void)
      | undefined;
    let pendingBootstrapPayloads: ReadonlyArray<string> | undefined;
    let socketWasCreated = false;
    const countingWebSocketConstructor: typeof webSocketConstructor = (url, options) => {
      try {
        const opened = webSocketConstructor(url, options);
        socket = opened;
        socketWasCreated = true;
        const bootstrapPayloads = bootstrapFramePayloadsOf(opened);
        if (registerBootstrapFrames !== undefined) {
          registerBootstrapFrames(bootstrapPayloads);
        } else {
          pendingBootstrapPayloads = bootstrapPayloads;
        }
        const countMessage = () => {
          inboundFrames += 1;
          awaitingReply = false;
        };
        const isEarlyClaimed =
          bootstrapPayloads !== undefined ||
          ("earlyClaimed" in opened && opened.earlyClaimed === true);
        if (!isEarlyClaimed) {
          opened.addEventListener("message", countMessage);
        } else {
          // Defer attaching the frame counter until Socket.fromWebSocket attaches its message
          // listener so an early-claimed socket cannot flush buffered frames before the reader
          // subscribes if the fiber yields between acquire and addEventListener.
          const originalAddEventListener = opened.addEventListener.bind(opened);
          let countingAttached = false;
          opened.addEventListener = (type, listener, listenerOptions) => {
            if (type === "message" && !countingAttached) {
              countingAttached = true;
              originalAddEventListener("message", countMessage);
            }
            return originalAddEventListener(type, listener, listenerOptions);
          };
        }
        return opened;
      } finally {
        Deferred.doneUnsafe(socketCreated, Exit.void);
      }
    };
    const layerSocket = Layer.effect(
      Socket.Socket,
      Effect.map(Effect.service(Socket.Socket), (rawSocket) =>
        gateSocketReader(joinSocketFrameParts(rawSocket), readerReadyLatch),
      ),
    ).pipe(
      Layer.provide(
        Socket.layerWebSocket(sessionSocketUrl(connection.socketUrl), {
          openTimeout: SOCKET_OPEN_TIMEOUT,
          ...(connection.socketHeaders === undefined ? {} : { headers: connection.socketHeaders }),
        }),
      ),
      Layer.provide(Layer.succeed(Socket.WebSocketConstructor, countingWebSocketConstructor)),
    );
    const layerProtocol = Layer.effect(
      RpcClient.Protocol,
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const baseProtocol = yield* RpcClient.makeProtocolSocket({
          pingInterval: options.pingInterval,
          pingTimeout: PING_TIMEOUT,
          retryTransientErrors: false,
          retryPolicy: Schedule.recurs(0),
          // RpcClient runs this before it fails the open requests.
          onPingTimeout: Effect.sync(() => {
            pingTimedOut = true;
          }),
        });
        // Teardown sends an interrupt per open stream, and a write to a closed
        // socket waits out the client's 1s interrupt timeout before reconnecting.
        // Requests still go through, so they fail with the protocol error.
        const guardedProtocol: RpcClient.Protocol["Service"] = {
          ...baseProtocol,
          send: (clientId, request, transferables) =>
            request._tag === "Request" || !Deferred.isDoneUnsafe(disconnected)
              ? baseProtocol.send(clientId, request, transferables)
              : Effect.void,
        };
        const adapter = yield* makeBootstrapProtocolAdapter({
          protocol: guardedProtocol,
          scope,
          readerReadyLatch,
          awaitSocketCreated: Deferred.await(socketCreated),
          onReplayedFrame: () => {
            inboundFrames += 1;
            awaitingReply = false;
          },
        });
        registerBootstrapFrames = adapter.registerSentFrames;
        if (socketWasCreated) {
          adapter.registerSentFrames(pendingBootstrapPayloads);
          pendingBootstrapPayloads = undefined;
        }
        return {
          ...adapter.protocol,
          send: Effect.fnUntraced(function* (clientId, request, transferables) {
            if (request._tag === "Request") {
              awaitingReply = true;
            }
            return yield* adapter.protocol.send(clientId, request, transferables);
          }),
        };
      }),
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
    const configRequestedAtMs = yield* Clock.currentTimeMillis;

    // Resolve cached ServerConfig + digest atomically from RAM or ServerConfigDigestCache.
    // Never stamp a boot cursor digest onto an uncoupled EnvironmentCacheStore.loadServerConfig().
    const memoryEntry = memoryDigestCache.get(connection.environmentId);
    const syncExternalEntry =
      memoryEntry === undefined
        ? externalDigestCache.getSync?.(connection.environmentId)
        : undefined;
    if (syncExternalEntry !== undefined) {
      memoryDigestCache.set(connection.environmentId, syncExternalEntry);
    }
    const immediateEntry = memoryEntry ?? syncExternalEntry;
    const hasAsyncAtomicCache =
      immediateEntry === undefined && externalDigestCache.get !== undefined;
    const bootDigest =
      hasAsyncAtomicCache && Option.isSome(cacheStore)
        ? cacheStore.value.readBootSyncCursorSync?.(connection.environmentId)?.knownConfigDigest
        : undefined;
    // When bootDigest is already known synchronously, let subscribeServerConfig and subscribeShell
    // queue onto the socket before reading SQLite so local cache decoding runs in parallel with RTT.
    const asyncCachedEntry =
      hasAsyncAtomicCache && externalDigestCache.get !== undefined
        ? bootDigest !== undefined
          ? yield* Effect.yieldNow.pipe(
              Effect.andThen(externalDigestCache.get(connection.environmentId)),
              Effect.orElseSucceed(() => Option.none<CachedServerConfigEntry>()),
              Effect.forkScoped,
            )
          : yield* externalDigestCache.get(connection.environmentId).pipe(
              Effect.orElseSucceed(() => Option.none<CachedServerConfigEntry>()),
              Effect.forkScoped({ startImmediately: true }),
            )
        : undefined;
    // When async get() finished synchronously (e.g. in-memory test store), use it right away.
    const polledAsyncEntry =
      asyncCachedEntry === undefined
        ? undefined
        : (() => {
            const exit = asyncCachedEntry.pollUnsafe();
            return exit !== undefined && Exit.isSuccess(exit)
              ? Option.getOrUndefined(exit.value)
              : undefined;
          })();
    if (polledAsyncEntry !== undefined) {
      memoryDigestCache.set(connection.environmentId, polledAsyncEntry);
    }
    const readyEntry = immediateEntry ?? polledAsyncEntry;
    const initialKnownConfigDigest = readyEntry?.digest ?? bootDigest;

    const sessionScope = yield* Scope.Scope;
    const digestPersistLock = yield* Semaphore.make(1);
    let digestPersistGeneration = 0;

    // Memory digest updates stay synchronous; disk encoding/SQLite persistence is forked and
    // serialized so initialConfigDeferred never stalls behind mobile cache encoding.
    const persistCachedDigest = Effect.fnUntraced(function* (
      config: ServerConfig,
      digest: string | undefined,
    ) {
      if (config.environment.environmentId !== connection.environmentId) return;
      const writeGeneration = ++digestPersistGeneration;
      if (digest === undefined) {
        memoryDigestCache.delete(connection.environmentId);
        const removeExternal = externalDigestCache.delete;
        if (removeExternal !== undefined) {
          yield* digestPersistLock
            .withPermits(1)(
              Effect.suspend(() =>
                writeGeneration !== digestPersistGeneration
                  ? Effect.void
                  : removeExternal(connection.environmentId),
              ),
            )
            .pipe(Effect.ignore, Effect.forkIn(sessionScope));
        }
        return;
      }
      const entry: CachedServerConfigEntry = {
        config: withoutEnvironmentThemes(config),
        digest,
      };
      memoryDigestCache.set(connection.environmentId, entry);
      const setExternal = externalDigestCache.set;
      if (setExternal !== undefined) {
        yield* digestPersistLock
          .withPermits(1)(
            Effect.suspend(() =>
              writeGeneration !== digestPersistGeneration
                ? Effect.void
                : setExternal(connection.environmentId, entry),
            ),
          )
          .pipe(Effect.ignore, Effect.forkIn(sessionScope));
      }
    });

    const resolveCachedConfigForDigest = Effect.fnUntraced(function* (digest: string) {
      const fromMemory = memoryDigestCache.get(connection.environmentId);
      if (
        fromMemory !== undefined &&
        fromMemory.digest === digest &&
        fromMemory.config.environment.environmentId === connection.environmentId
      ) {
        return fromMemory.config;
      }
      if (asyncCachedEntry === undefined) return undefined;
      const loaded = yield* Fiber.join(asyncCachedEntry).pipe(
        Effect.orElseSucceed(() => Option.none<CachedServerConfigEntry>()),
      );
      if (
        Option.isSome(loaded) &&
        loaded.value.digest === digest &&
        loaded.value.config.environment.environmentId === connection.environmentId
      ) {
        memoryDigestCache.set(connection.environmentId, loaded.value);
        return loaded.value.config;
      }
      return undefined;
    });

    const consumeConfigEvent = Effect.fnUntraced(function* (
      rawEvent: ServerConfigStreamEvent,
    ): Effect.fn.Return<boolean> {
      let event = expandServerConfigStreamEvent(rawEvent);
      if (rawEvent.type === "snapshot-unchanged") {
        const cachedConfig = yield* resolveCachedConfigForDigest(rawEvent.configDigest);
        if (cachedConfig === undefined) {
          // Cached config was evicted or mismatched after boot cursor; caller falls back to full snapshot.
          memoryDigestCache.delete(connection.environmentId);
          return false;
        }
        const hydratedConfig: ServerConfig = {
          ...cachedConfig,
          environment: rawEvent.environment,
          ...(rawEvent.serverTime === undefined ? {} : { serverTime: rawEvent.serverTime }),
        };
        event = {
          version: 1,
          type: "snapshot",
          config: hydratedConfig,
          configDigest: rawEvent.configDigest,
        };
      }
      const isInitialConfig =
        event.type === "snapshot" && !Deferred.isDoneUnsafe(initialConfigDeferred);
      if (isInitialConfig) options.onInitialConfig?.();
      const buffered = yield* Ref.modify(serverConfigState, (current) => {
        const projection = applyServerConfigProjection(
          Option.map(current, (state) => state.projection),
          event,
        );
        if (Option.isNone(projection)) {
          return [Option.none<BufferedServerConfigEvent>(), current] as const;
        }
        const next = {
          projection: projection.value,
          revision: Option.match(current, {
            onNone: () => 1,
            onSome: (state) => state.revision + 1,
          }),
          themesEvent:
            event.type === "environmentThemesUpdated"
              ? event
              : Option.getOrUndefined(current)?.themesEvent,
          sourcesEvent:
            event.type === "usageLimitSourcesUpdated"
              ? event
              : Option.getOrUndefined(current)?.sourcesEvent,
          pressureEvent:
            event.type === "hostPressureUpdated"
              ? event
              : Option.getOrUndefined(current)?.pressureEvent,
        } satisfies ServerConfigReplayState;
        return [
          Option.some({ event, replay: next, revision: next.revision }),
          Option.some(next),
        ] as const;
      });
      if (Option.isSome(buffered)) {
        switch (event.type) {
          case "snapshot":
          case "keybindingsUpdated":
          case "providerStatuses":
          case "providerStatusDeltas":
          case "settingsUpdated":
            yield* persistCachedDigest(buffered.value.replay.projection.config, event.configDigest);
            break;
          default:
            break;
        }
      }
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
      return true;
    });

    const runConfigStream = Effect.fnUntraced(function* (knownConfigDigest: string | undefined) {
      let needsFullFallback = false;
      yield* protocolClient[WS_METHODS.subscribeServerConfig](
        onDemandSnapshots({
          ...serverConfigInput,
          ...(knownConfigDigest === undefined ? {} : { knownConfigDigest }),
        }),
      ).pipe(
        Stream.takeUntilEffect((event) =>
          consumeConfigEvent(event).pipe(
            Effect.map((handled) => {
              if (!handled) needsFullFallback = true;
              return !handled;
            }),
          ),
        ),
        Stream.runDrain,
      );
      return needsFullFallback;
    });

    const serverConfigSource = Effect.gen(function* () {
      const needsFallback = yield* runConfigStream(initialKnownConfigDigest);
      if (needsFallback) {
        yield* runConfigStream(undefined);
      }
    }).pipe(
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
    yield* serverConfigSource.pipe(Effect.forkScoped({ startImmediately: true }));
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
    ).pipe(
      Effect.filterOrElse(
        (config) => config.environment.environmentId === connection.environmentId,
        (config) =>
          environmentMismatchError({
            expected: connection.environmentId,
            actual: config.environment.environmentId,
          }),
      ),
      Effect.flatMap((config) => {
        // When opensBeforeDescriptor skipped GET /.well-known/t3/environment, the socket's
        // first ServerConfig carries the environment descriptor to check compatibility.
        const compatibilityError =
          connection.descriptor === undefined &&
          config.environment.orchestrationProtocolVersion !== undefined
            ? orchestrationProtocolCompatibilityError(config.environment)
            : null;
        return compatibilityError !== null
          ? Effect.fail(compatibilityError)
          : Effect.succeed(config);
      }),
      Effect.withSpan("environment.initialSync"),
    );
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
    const subscribeServerConfig = (input: ServerConfigSubscriptionInput = serverConfigInput) =>
      Stream.unwrap(
        validatedInitialConfig.pipe(
          Effect.as(
            Equal.equals(input, serverConfigInput)
              ? serverConfigEvents
              : protocolClient[WS_METHODS.subscribeServerConfig](onDemandSnapshots(input)),
          ),
        ),
      );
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

    return {
      client: protocolClient,
      initialConfig,
      subscribeServerConfig,
      ready: initialConfig.pipe(Effect.asVoid),
      probe,
      inboundFrames: Effect.sync(() => inboundFrames),
      awaitingReply: Effect.sync(() => awaitingReply),
      // The config stream also fails on disconnect, and only it can report a decode failure.
      closed: Deferred.await(configSubscriptionClosed),
    } satisfies RpcSession;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = (options: RpcSessionOptions) => Layer.effect(RpcSessionFactory, make(options));
