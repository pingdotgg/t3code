import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

// ACP has no signal for work an agent began on its own at startup.
const AGENT_FINISH_WINDOW = "10 seconds";

/**
 * Runs a short check whose agent process lives in the given scope, and returns as soon as the check
 * ends or is interrupted. The process gets a moment longer: agents can refresh a single-use sign-in
 * token at startup, and stopping one before it saves the new token signs the user out.
 */
export const runAgentCheck = Effect.fn("AcpRegistry.runAgentCheck")(function* <A, E, R>(
  owner: Scope.Scope,
  check: (processScope: Scope.Scope) => Effect.Effect<A, E, R>,
) {
  return yield* Effect.acquireUseRelease(Scope.fork(owner), check, (processScope) =>
    Effect.sleep(AGENT_FINISH_WINDOW).pipe(
      Effect.andThen(Scope.close(processScope, Exit.void)),
      Effect.interruptible,
      // Closing the owner stops the wait and closes the process scope at once.
      Effect.forkIn(owner),
    ),
  );
});
