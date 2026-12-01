import type { ServerConfig as ServerConfigValue } from "@t3tools/contracts";
import * as Context from "effect/Context";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as T3Rpc from "./T3Rpc.ts";

export class ServerConfig extends Context.Service<
  ServerConfig,
  {
    /** The connected server's config: the latest value on subscribe, then each change. */
    readonly config: Stream.Stream<ServerConfigValue>;
  }
>()("@t3tools/web-effect/services/ServerConfig") {}

/**
 * Projects the config, re-emitting only when one of `keys` changed. Events replace just the
 * fields they carry, so `keys` must name every event-updated field `project` reads.
 */
export const selectConfig =
  <K extends keyof ServerConfigValue, A>(
    keys: ReadonlyArray<K>,
    project: (config: ServerConfigValue) => A,
  ) =>
  <E>(self: Stream.Stream<ServerConfigValue, E>): Stream.Stream<A, E> =>
    self.pipe(
      Stream.changesWith((a, b) => keys.every((key) => a[key] === b[key])),
      Stream.map(project),
    );

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  // client-runtime folds the session's own config subscription once for every reader.
  const config = Stream.unwrap(Effect.map(rpc.environmentId, servers.config)).pipe(
    Stream.filter((value): value is ServerConfigValue => value !== null),
  );
  return { config };
});

export const layer = Layer.effect(ServerConfig, make);

/** Tests: emits `initial` (when given) and stays open, like a live subscription. */
export const makeMemory = (initial?: ServerConfigValue) =>
  Layer.succeed(ServerConfig, {
    config:
      initial === undefined ? Stream.never : Stream.concat(Stream.succeed(initial), Stream.never),
  });

export const layerMemory = makeMemory();
