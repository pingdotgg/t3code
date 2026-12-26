import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ShellState } from "../model.ts";
import { T3Server } from "../services/T3Server.ts";
import { environmentRouter } from "./environment.ts";

/** One environment's projects and threads, as its server pushes them. */
export class LiveShells extends Query.StreamService<LiveShells>()("shell/LiveShells", {
  args: { environmentId: EnvironmentId },
  success: ShellState,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Server>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(T3Server, (server) => server.shellStream)),
        );
    }),
  );
}
