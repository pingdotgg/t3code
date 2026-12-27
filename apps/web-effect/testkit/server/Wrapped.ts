import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { answer, WsDefect } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

export interface WrappedOptions {
  /**
   * The machine's year; `"outdated"` is a T3 Code from before Wrapped, which rejects the method,
   * and `"failing"` a server whose read fails. A year with no prompts unless set.
   */
  readonly history?: WrappedHistory | "outdated" | "failing";
  /** The year answers only once this completes, for a story that reads the start page meanwhile. */
  readonly held?: Effect.Effect<void>;
}

const EMPTY: WrappedHistory = {
  threads: [],
  models: [],
  prompts: [],
  settled: [],
  turns: [],
  tasks: [],
};

export const install = (ctx: ServerContext, options: WrappedOptions = {}) => {
  const history = options.history ?? EMPTY;
  return answer(ctx.host, WS_METHODS.serverGetWrappedHistory, () => {
    const reply =
      history === "outdated"
        ? // effect's RpcServer answers a method it does not know with this defect.
          Effect.die(
            new WsDefect({ message: `Unknown request tag: ${WS_METHODS.serverGetWrappedHistory}` }),
          )
        : history === "failing"
          ? Effect.die(new WsDefect({ message: "The year could not be read." }))
          : Effect.succeed(history);
    return options.held === undefined ? reply : Effect.andThen(options.held, reply);
  });
};
