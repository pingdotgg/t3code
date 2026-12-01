import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import * as Environments from "./Environments.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";

/** The clients of one environment. Area services read it; which environment is chosen by layer. */
export class T3Rpc extends Context.Service<
  T3Rpc,
  {
    /** The environment these clients reach, once the primary's id is known. */
    readonly environmentId: Effect.Effect<EnvironmentId>;
    /** The environment's current RPC client, waiting for the supervisor to connect. */
    readonly client: Effect.Effect<WsRpcProtocolClient, Environments.ClientError>;
    /** Runs a client-runtime operation in this environment once it has a session. */
    readonly run: <A, E>(
      operation: Effect.Effect<
        A,
        E,
        EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
      >,
    ) => Effect.Effect<A, E | Environments.ClientError>;
    /**
     * Runs a client-runtime operation now, failing as unavailable without a session; for
     * changes that client-runtime keeps on the device until the environment is back.
     */
    readonly tryRun: <A, E>(
      operation: Effect.Effect<
        A,
        E,
        EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
      >,
    ) => Effect.Effect<A, E | Environments.ClientError>;
    /**
     * A subscription that follows the environment's sessions: it starts on each new session and
     * resubscribes when its stream drops on a live one. Use it for durable streams.
     */
    readonly follow: <A, E>(
      run: (client: WsRpcProtocolClient) => Stream.Stream<A, E>,
    ) => Stream.Stream<A, E>;
    /** Asks the supervisor to reconnect now, such as after pairing. */
    readonly reset: Effect.Effect<void>;
    /** HTTP to the environment with its credentials; non-2xx is an error. */
    readonly http: HttpClient.HttpClient;
    /**
     * Where `<img>`, `EventSource` and WebSocket media reach `basePath` on the environment: by cookie
     * on this page's own server, else with a short-lived ticket minted over its prepared connection.
     */
    readonly mediaAccess: (
      basePath: string,
    ) => Effect.Effect<DeviceHubAccess, Environments.MediaAccessError>;
  }
>()("@t3tools/web-effect/services/T3Rpc") {}

/** `null` binds the primary environment, the one that serves this page. */
export const layerForEnvironment = (environmentId: EnvironmentId | null) =>
  Layer.effect(
    T3Rpc,
    Effect.map(Effect.service(Environments.Environments), (environments) =>
      environments.rpc(environmentId),
    ),
  );

/** Tests use per-area memory services; any accidental live RPC use fails loudly. */
export const layerUnavailable = Layer.succeed(T3Rpc, {
  environmentId: Effect.succeed(memoryEnvironmentId),
  client: Effect.fail(new Environments.RpcUnavailableError()),
  run: Effect.fn("T3Rpc.run")(function* () {
    return yield* new Environments.RpcUnavailableError();
  }),
  tryRun: Effect.fn("T3Rpc.tryRun")(function* () {
    return yield* new Environments.RpcUnavailableError();
  }),
  follow: () => Stream.die("T3Rpc is unavailable in memory mode"),
  reset: Effect.void,
  http: HttpClient.make(() => Effect.die("T3Rpc HTTP is unavailable in memory mode")),
  mediaAccess: Effect.fn("T3Rpc.mediaAccess")(function* () {
    return yield* new Environments.RpcUnavailableError();
  }),
});
