import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { BaseRuntimeContext } from "../RuntimeContext.ts";

/**
 * A host runtime context that runs a long-lived program: it registers
 * background work with `run`. Kept apart from `Process.ts`, whose HTTP server
 * and sandbox agent a Worker bundle must not carry.
 */
export interface ProcessContext extends BaseRuntimeContext {
  run: <Req = never, RunReq = never>(
    effect: Effect.Effect<void, never, RunReq>,
  ) => Effect.Effect<void, never, Req | RunReq>;
}

/**
 * Long-running host loop registration (`run`). Provided by `Platform` when the
 * execution context implements {@link ProcessContext} (i.e. carries `run`).
 *
 * `Platform` wires this automatically for every host runtime context that
 * implements `run` (EC2 instances, ECS tasks, processes), so an inline program
 * can `yield* ServerHost` and call `host.run(...)` during plan/deploy without
 * the caller providing the layer itself.
 */
export class ServerHost extends Context.Service<ServerHost, Pick<ProcessContext, "run">>()(
  "Alchemy::ServerHost",
) {}
