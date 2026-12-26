import * as NodeWS from "@effect/platform-node/NodeWS";
import type { AuthAccessSnapshot, AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type { ServerConfig as ServerConfigSnapshot } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig, type CliAuthLocationFlags } from "./config.ts";

class ServiceRpcError extends Schema.TaggedError<ServiceRpcError>()("ServiceRpcError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
}

export const isServiceRpcError = Schema.is(ServiceRpcError);

type WsServiceRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof WsRpcGroup>,
  RpcClientError.RpcClientError
>;

const DEFAULT_RPC_TIMEOUT = Duration.seconds(30);
const SESSION_TTL = Duration.minutes(2);

export function formatServiceRpcCause(cause: unknown, fallback: string): string {
  if (isServiceRpcError(cause)) return cause.message;
  if (Cause.isTimeoutError(cause)) {
    return "The running T3 Code server did not reply in time. Retry or check server status.";
  }
  if (
    Predicate.isObject(cause) &&
    "message" in cause &&
    typeof cause.message === "string" &&
    cause.message.trim().length > 0 &&
    !("reason" in cause)
  ) {
    return cause.message;
  }
  return fallback;
}

/**
 * Connects to the active T3 Code service over its WebSocket RPC endpoint using a
 * short-lived scoped session, revoking that session on exit. Never creates
 * directories, writes settings directly, or starts a second server.
 */
export const withServiceRpc = Effect.fn("cli.serviceRpc.withServiceRpc")(function* <A, E, R>(
  options: CliAuthLocationFlags & {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly clientLabel: string;
    readonly quietLogs?: boolean;
    readonly includeHttpUsageLimitSources?: boolean;
    readonly timeout?: Duration.Input;
  },
  run: (client: WsServiceRpcClient) => Effect.Effect<A, E, R>,
) {
  const quietLogs = options.quietLogs ?? true;
  const config = yield* resolveCliAuthConfig(options, yield* GlobalFlag.LogLevel, {
    quietLogs,
    prepareDirectories: false,
  });
  const minimumLogLevel = quietLogs ? "Error" : config.logLevel;
  const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
  );
  if (Option.isNone(state)) {
    return yield* new ServiceRpcError({
      message: `No running T3 Code server uses ${config.baseDir}. Start t3 or select its --base-dir.`,
    });
  }

  const url = new URL("/ws", state.value.origin);
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  if (options.includeHttpUsageLimitSources) {
    url.searchParams.set(CLIENT_CAPABILITIES_QUERY_PARAM, HTTP_USAGE_LIMIT_SOURCES_CAPABILITY);
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  // Lazy import keeps --help and offline commands free of SQLite/auth initialization.
  const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));

  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* Effect.acquireUseRelease(
      auth.issueSession({
        scopes: options.scopes,
        subject: "cli",
        label: options.clientLabel,
        ttl: SESSION_TTL,
      }),
      (session) => {
        const protocolLayer = RpcClient.layerProtocolSocket().pipe(
          Layer.provide(
            Socket.layerWebSocket(url.toString(), {
              headers: { authorization: `Bearer ${session.token}` },
            }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
          ),
          Layer.provide(RpcSerialization.layerJson),
        );
        return RpcClient.make(WsRpcGroup).pipe(
          Effect.flatMap((client) => run(client)),
          Effect.scoped,
          Effect.provide(protocolLayer),
          Effect.timeout(options.timeout ?? DEFAULT_RPC_TIMEOUT),
        );
      },
      (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
  );
});

export const readServerConfigWithUsageLimitSources = Effect.fn(
  "cli.serviceRpc.readServerConfigWithUsageLimitSources",
)(function* (client: WsServiceRpcClient) {
  const result = yield* client[WS_METHODS.subscribeServerConfig]({
    usageLimitSources: true,
  }).pipe(
    Stream.scan(
      () => undefined as ServerConfigSnapshot | undefined,
      (snapshot, event) => {
        if (event.type === "snapshot") return event.config;
        if (!snapshot) return snapshot;
        if (event.type === "settingsUpdated") {
          return { ...snapshot, settings: event.payload.settings };
        }
        if (event.type === "providerStatuses") {
          return { ...snapshot, providers: event.payload.providers };
        }
        if (event.type === "usageLimitSourcesUpdated") {
          return { ...snapshot, usageLimitSources: event.payload.sources };
        }
        return snapshot;
      },
    ),
    Stream.filter(
      (snapshot) =>
        snapshot !== undefined &&
        (!snapshot.environment.capabilities.usageLimitSources ||
          (snapshot.usageLimitSources !== undefined &&
            Object.entries(snapshot.settings.usageLimitSources).every(
              ([id, source]) =>
                !source.enabled || snapshot.usageLimitSources?.some((value) => value.id === id),
            ))),
    ),
    Stream.runHead,
  );
  const snapshot = Option.getOrUndefined(result);
  if (snapshot === undefined) {
    return yield* new ServiceRpcError({
      message: "The server did not return a configuration snapshot.",
    });
  }
  return snapshot;
});

export const readAuthAccessSnapshot = Effect.fn("cli.serviceRpc.readAuthAccessSnapshot")(function* (
  client: WsServiceRpcClient,
) {
  const result = yield* client[WS_METHODS.subscribeAuthAccess]({}).pipe(
    Stream.filter((event) => event.type === "snapshot"),
    Stream.map((event): AuthAccessSnapshot => event.payload),
    Stream.runHead,
  );
  const snapshot = Option.getOrUndefined(result);
  if (snapshot === undefined) {
    return yield* new ServiceRpcError({
      message: "The server did not return an auth access snapshot.",
    });
  }
  return snapshot;
});
