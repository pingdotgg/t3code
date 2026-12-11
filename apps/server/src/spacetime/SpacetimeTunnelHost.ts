// oxlint-disable effecttsgo/node-builtin-import -- Names a self-made tunnel database with a random id.
import * as NodeCrypto from "node:crypto";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { moduleBundleUrl } from "@t3tools/spacetime-tunnel/moduleBundle";
import { tunnelOrigin } from "@t3tools/spacetime-tunnel/protocol";
import * as Spacetime from "@t3tools/spacetime-tunnel/spacetime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

import * as ServerConfig from "../config.ts";
import { serveTunnelFrames } from "./tunnelBridge.ts";

export class SpacetimeTunnelModuleMissingError extends Schema.TaggedError<SpacetimeTunnelModuleMissingError>()(
  "SpacetimeTunnelModuleMissingError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The tunnel module is not built at ${this.path}; run \`vp run module:build\` in packages/spacetime-tunnel.`;
  }
}

/** Everything a client needs to reach this host through its tunnel database, kept across restarts. */
const TunnelHostState = Schema.Struct({
  server: Schema.String,
  database: Schema.String,
  host: Spacetime.SpacetimeAccount,
  client: Spacetime.SpacetimeAccount,
});
const TunnelHostStateJson = Schema.fromJsonString(TunnelHostState);
const decodeState = Schema.decodeEffect(TunnelHostStateJson);
const encodeState = Schema.encodeEffect(TunnelHostStateJson);

export class SpacetimeTunnelNotSetUpError extends Schema.TaggedError<SpacetimeTunnelNotSetUpError>()(
  "SpacetimeTunnelNotSetUpError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `This server has no Spacetime tunnel yet (nothing at ${this.path}). Start it with T3CODE_FEATURE_FLAGS=spacetime_tunnels first.`;
  }
}

const tunnelStatePath = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "spacetime-tunnel.json");

/** The tunnel origin a client addresses and the SpacetimeDB access it needs to reach this host. */
export const readTunnelClientAccess = Effect.fn("SpacetimeTunnelHost.readClientAccess")(function* (
  stateDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const statePath = tunnelStatePath(yield* Path.Path, stateDir);
  const state = yield* fileSystem.readFileString(statePath).pipe(
    Effect.flatMap(decodeState),
    Effect.mapError((cause) => new SpacetimeTunnelNotSetUpError({ path: statePath, cause })),
  );
  return {
    origin: tunnelOrigin(state.database),
    access: { server: state.server, token: state.client.token },
  };
});

const reconnectBackoff = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

// Node's own WebSocket drops a custom `Host`; the `ws` one sends it. Effect drops its listeners
// before closing a socket that is still connecting, and `ws` then emits an `error` nobody handles,
// which would exit the server.
export const layerLoopbackWebSocket = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeWS.layerWebSocketConstructor));

/**
 * Reuses this host's tunnel database, or creates one when there is none on `server`. The host
 * owns it and one client identity may join; the relay takes over creating them later.
 */
const ensureTunnelDatabase = Effect.fn("SpacetimeTunnelHost.ensureDatabase")(function* (
  server: string,
  statePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const saved = yield* fileSystem
    .readFileString(statePath)
    .pipe(Effect.flatMap(decodeState), Effect.option);
  if (
    Option.isSome(saved) &&
    saved.value.server === server &&
    (yield* Spacetime.databaseExists(server, saved.value.database))
  ) {
    return saved.value;
  }
  const bundlePath = yield* path.fromFileUrl(moduleBundleUrl).pipe(Effect.orDie);
  const bundle = yield* fileSystem
    .readFile(bundlePath)
    .pipe(
      Effect.mapError(
        (cause) => new SpacetimeTunnelModuleMissingError({ path: bundlePath, cause }),
      ),
    );
  const [host, client] = yield* Effect.all([
    Spacetime.createIdentity(server),
    Spacetime.createIdentity(server),
  ]);
  const database = `t3-tunnel-${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  yield* Spacetime.publishDatabase({ server, database, token: host.token, bundle });
  const state = { server, database, host, client };
  // The tokens sign in as the host and the client, so only this user may read them.
  yield* fileSystem.writeFileString(statePath, yield* encodeState(state), {
    mode: 0o600,
  });
  return state;
});

/** Serves this host through a SpacetimeDB tunnel database until interrupted, reconnecting on loss. */
export const runSpacetimeTunnelHost = Effect.fn("SpacetimeTunnelHost.run")(
  function* (options: { readonly server: string; readonly localOrigin: string }) {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const statePath = tunnelStatePath(path, config.stateDir);
    const serveOnce = Effect.gen(function* () {
      const state = yield* ensureTunnelDatabase(options.server, statePath);
      const connection = yield* Spacetime.connect({
        server: state.server,
        database: state.database,
        token: state.host.token,
      });
      yield* connection.allow(state.client.identity);
      const origin = tunnelOrigin(state.database);
      yield* Effect.logInfo("Spacetime tunnel is serving this host", {
        database: state.database,
        origin,
        clientTokenIn: statePath,
      });
      return yield* Effect.raceFirst(
        serveTunnelFrames({
          frames: connection.frames,
          send: connection.send,
          localOrigin: options.localOrigin,
          virtualHost: new URL(origin).host,
        }),
        connection.disconnected,
      );
    }).pipe(Effect.scoped);
    return yield* serveOnce.pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Spacetime tunnel stopped; retrying", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- the host serves its tunnel for as long as it runs; the capped backoff runs until the fiber is interrupted
      Effect.retry(reconnectBackoff),
    );
  },
  Effect.provide(Layer.merge(NodeHttpClient.layerNodeHttp, layerLoopbackWebSocket)),
);
