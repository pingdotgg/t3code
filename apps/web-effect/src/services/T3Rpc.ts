import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as Environments from "./Environments.ts";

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
     * HTTP to a URL the environment signed, such as an attachment upload: resolved against its
     * base URL with no credentials, so it works over every connection, relay included.
     */
    readonly signedHttp: HttpClient.HttpClient;
    /** A path on the environment as an absolute URL, as apps/web's resolveAssetUrl. */
    readonly resolveUrl: (relativeUrl: string) => Effect.Effect<string, Environments.ClientError>;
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
