import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

type Clear = (environmentId: EnvironmentId) => Promise<void> | void;

class EnvironmentOwnedDataClearError extends Schema.TaggedError<EnvironmentOwnedDataClearError>()(
  "EnvironmentOwnedDataClearError",
  { cause: Schema.Defect() },
) {}

// The state these clear imports the connection runtime, so it registers here instead.
const clears: Clear[] = [];

/** Runs `clear` when an environment is removed from this device, as apps/mobile clears its data. */
export function clearWhenEnvironmentRemoved(clear: Clear): void {
  clears.push(clear);
}

export const layer = Layer.succeed(
  Persistence.EnvironmentOwnedDataCleanup,
  Persistence.EnvironmentOwnedDataCleanup.of({
    clear: Effect.fn("Persistence.EnvironmentOwnedDataCleanup.clear")((environmentId) =>
      // Each clear settles on its own, so one failure does not stop the others.
      Effect.forEach(
        clears,
        (clear) =>
          Effect.tryPromise({
            try: async () => clear(environmentId),
            catch: (cause) => new EnvironmentOwnedDataClearError({ cause }),
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not clear environment-owned data.", {
                environmentId,
                ...safeErrorLogAttributes(error.cause),
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  }),
);
