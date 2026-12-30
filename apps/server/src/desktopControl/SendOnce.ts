/** One message, sent in the first way that works. */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

/**
 * A way that fails can still have delivered the message, as when the thread can't be read back
 * after it. The command's receipt tells, so the next way is only tried for a message nobody took.
 */
export const sendOnce = <E>(
  threads: Pick<ThreadManagementService["Service"], "hasReceipt" | "hasAcceptedReceipt">,
  threadId: ThreadId,
  commandId: CommandId,
  way: (commandId: CommandId) => Effect.Effect<unknown, E>,
  ...others: ReadonlyArray<(commandId: CommandId) => Effect.Effect<unknown, E>>
): Effect.Effect<void, E> =>
  way(commandId).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (yield* threads.hasAcceptedReceipt(commandId, threadId)) return;
        const [next, ...rest] = others;
        if (next === undefined) return yield* Effect.fail(error);
        // A refused command stays refused under its id. Any other is safe to repeat under it.
        const again = (yield* threads.hasReceipt(commandId))
          ? CommandId.make(`${commandId}:again`)
          : commandId;
        yield* sendOnce(threads, threadId, again, next, ...rest);
      }),
    ),
  );
