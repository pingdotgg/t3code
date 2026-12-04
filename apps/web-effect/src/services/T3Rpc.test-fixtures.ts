import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import * as Environments from "./Environments.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import { T3Rpc } from "./T3Rpc.ts";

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
  signedHttp: HttpClient.make(() => Effect.die("T3Rpc HTTP is unavailable in memory mode")),
  resolveUrl: Effect.fn("T3Rpc.resolveUrl")((relativeUrl: string) =>
    Effect.succeed(new URL(relativeUrl, "http://memory.test").href),
  ),
  mediaAccess: Effect.fn("T3Rpc.mediaAccess")(function* () {
    return yield* new Environments.RpcUnavailableError();
  }),
});
