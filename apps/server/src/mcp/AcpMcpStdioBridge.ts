import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  AcpMcpBridgeError as RuntimeBridgeError,
  type AcpMcpStdioBridgeOptions,
  type McpToolSessionOptions,
  makeMcpToolSession,
  runAcpMcpStdioBridgeAsync,
} from "./AcpMcpStdioBridgeRuntime.ts";

export { runAcpMcpCliFastPath } from "./AcpMcpStdioBridgeRuntime.ts";
export type {
  AcpMcpStdioBridgeOptions,
  McpToolSessionOptions,
} from "./AcpMcpStdioBridgeRuntime.ts";

const JsonRpcError = Schema.Struct({ code: Schema.Number, message: Schema.String });

export class AcpMcpBridgeError extends Schema.TaggedError<AcpMcpBridgeError>()(
  "AcpMcpBridgeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    /** The JSON-RPC error the server answered with, when it answered. */
    rpcError: Schema.optional(JsonRpcError),
  },
) {}

const bridgeError = (cause: unknown): AcpMcpBridgeError =>
  new AcpMcpBridgeError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
    ...(cause instanceof RuntimeBridgeError && cause.rpcError !== undefined
      ? { rpcError: cause.rpcError }
      : {}),
  });

// Wait for reader cancellation as well as aborting fetch when an Effect caller is interrupted.
const runPromise = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      return { controller, pending: run(controller.signal) };
    }),
    ({ pending }) => Effect.tryPromise({ try: () => pending, catch: bridgeError }),
    ({ controller, pending }) =>
      Effect.promise(async () => {
        controller.abort();
        await pending.catch(() => undefined);
      }),
  );

export interface McpToolSession {
  readonly call: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, AcpMcpBridgeError>;
}

export const mcpToolSession: (
  options: McpToolSessionOptions,
) => Effect.Effect<McpToolSession, AcpMcpBridgeError, Scope.Scope> = Effect.fn(
  "AcpMcpStdioBridge.mcpToolSession",
)(function* (options) {
  const session = makeMcpToolSession(options);
  yield* Effect.addFinalizer(() => Effect.promise(() => session.close()));
  yield* runPromise((signal) => session.initialize(signal));
  return {
    call: (tool, args) => runPromise((signal) => session.call(tool, args, signal)),
  };
});

export function runAcpMcpStdioBridge(options: AcpMcpStdioBridgeOptions): Effect.Effect<void> {
  return runPromise((signal) => runAcpMcpStdioBridgeAsync(options, signal)).pipe(Effect.orDie);
}
