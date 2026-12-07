import type {
  EnvironmentId,
  PluginBoardMoveInput,
  PluginBoardMoveResult,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

interface EnvironmentQueue {
  tail: Promise<unknown>;
  queued: number;
  revision: number | undefined;
}

// A queued edit can start before the live snapshot reflects the preceding edit's revision.
export function createBoardMoveQueue() {
  const queues = new Map<EnvironmentId, EnvironmentQueue>();

  return function enqueue<E>(
    environmentId: EnvironmentId,
    input: PluginBoardMoveInput,
    send: (input: PluginBoardMoveInput) => Promise<AtomCommandResult<PluginBoardMoveResult, E>>,
  ): Promise<AtomCommandResult<PluginBoardMoveResult, E>> {
    const queue = queues.get(environmentId) ?? {
      tail: Promise.resolve(),
      queued: 0,
      revision: undefined,
    };
    queues.set(environmentId, queue);
    queue.queued++;

    const run = queue.tail
      .then(async () => {
        const result = await send({
          ...input,
          expectedRevision: Math.max(input.expectedRevision, queue.revision ?? 0),
        });
        queue.revision = result._tag === "Success" ? result.value.revision : undefined;
        return result;
      })
      .finally(() => {
        if (--queue.queued === 0) queues.delete(environmentId);
      });
    queue.tail = run.catch(() => undefined);
    return run;
  };
}
