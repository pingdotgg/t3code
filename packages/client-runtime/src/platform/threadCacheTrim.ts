import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

/** Bytes of saved threads one environment keeps on a client; the least recently saved go first. */
export const THREAD_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const SAVES_PER_TRIM = 16;

/**
 * Trims an environment's saved threads after its first save since the app started and after
 * every 16th from then on. The trim runs detached, so a save never waits for it, and an
 * environment exceeds its budget by at most the saves between two trims.
 */
export function makeThreadCacheTrimSchedule<A, E>(
  trim: (environmentId: EnvironmentId) => Effect.Effect<A, E>,
) {
  const saves = new Map<EnvironmentId, number>();
  return {
    afterSave: (environmentId: EnvironmentId) =>
      Effect.suspend(() => {
        const count = saves.get(environmentId) ?? 0;
        saves.set(environmentId, (count + 1) % SAVES_PER_TRIM);
        return count === 0
          ? trim(environmentId).pipe(Effect.ignore, Effect.forkDetach, Effect.asVoid)
          : Effect.void;
      }),
    clearEnvironment: (environmentId: EnvironmentId) => {
      saves.delete(environmentId);
    },
  };
}
