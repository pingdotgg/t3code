import type {
  EnvironmentId,
  PluginBoardMoveInput,
  PluginBoardMoveResult,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

interface Lane {
  tail: Promise<unknown>;
  queued: number;
  revision: number | undefined;
}

/**
 * Sends each environment's board moves one at a time, in call order. A move that waited behind
 * another expects at least the revision that move was acknowledged at, which the live board may
 * not have caught up to yet.
 */
export function createBoardMoveQueue() {
  const lanes = new Map<EnvironmentId, Lane>();

  return function enqueue<E>(
    environmentId: EnvironmentId,
    input: PluginBoardMoveInput,
    send: (input: PluginBoardMoveInput) => Promise<AtomCommandResult<PluginBoardMoveResult, E>>,
  ): Promise<AtomCommandResult<PluginBoardMoveResult, E>> {
    const lane = lanes.get(environmentId) ?? {
      tail: Promise.resolve(),
      queued: 0,
      revision: undefined,
    };
    lanes.set(environmentId, lane);
    lane.queued++;

    const run = lane.tail
      .then(async () => {
        const result = await send({
          ...input,
          expectedRevision: Math.max(input.expectedRevision, lane.revision ?? 0),
        });
        lane.revision = result._tag === "Success" ? result.value.revision : undefined;
        return result;
      })
      .finally(() => {
        if (--lane.queued === 0) lanes.delete(environmentId);
      });
    lane.tail = run.catch(() => undefined);
    return run;
  };
}
