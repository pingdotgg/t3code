import { Persistence } from "@t3tools/client-runtime/platform";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

export interface ClearNitroEnvironmentCacheDeps {
  readonly clearThreadWrites: (environmentId: EnvironmentId) => void;
  readonly forgetServerConfig: (environmentId: EnvironmentId) => void;
  readonly clearImages: (environmentId: EnvironmentId) => Promise<void>;
  readonly clearQueries: (
    environmentId: EnvironmentId,
    afterRemove: () => Promise<void>,
  ) => Promise<void>;
  readonly removeEnvironmentDir: (environmentId: EnvironmentId) => Promise<void>;
}

/**
 * Clears one environment's file-backed caches atomically: cancels pending thread/config work,
 * drains in-flight query and image writes before removing the environment directory, holds new
 * query saves until directory removal finishes, and preserves typed `ConnectionPersistenceError`.
 */
export const clearNitroEnvironmentCache = Effect.fnUntraced(function* (
  environmentId: EnvironmentId,
  deps: ClearNitroEnvironmentCacheDeps,
) {
  deps.clearThreadWrites(environmentId);
  deps.forgetServerConfig(environmentId);
  const imageClear = deps.clearImages(environmentId);
  yield* Effect.tryPromise({
    try: () =>
      deps.clearQueries(environmentId, async () => {
        await imageClear;
        await deps.removeEnvironmentDir(environmentId);
      }),
    catch: (cause) =>
      new Persistence.ConnectionPersistenceError({
        operation: "clear-environment",
        message: `Could not clear environment: ${String(cause)}`,
      }),
  });
});
