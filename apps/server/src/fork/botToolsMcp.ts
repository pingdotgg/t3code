import * as Effect from "effect/Effect";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { loadCaller } from "../mcp/threadAccess.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { isLimitedAtLaunch, startsUnwalled } from "./botTools.ts";

/**
 * `schedule_task` from a walled thread: only a task bound to the thread itself, which keeps its wall. A saved task
 * carries no switches, so one that starts a new thread would start it unwalled. Changing or deleting a saved task (the
 * owner's, as likely as its own) is refused.
 */
export const refuseLimitedSchedule = Effect.fn("botTools.refuseLimitedSchedule")(function* (
  input:
    | {
        readonly bindToCurrentThread?: boolean | undefined;
        readonly projectId?: string | undefined;
      }
    | "update"
    | "delete",
) {
  const { caller } = yield* loadCaller();
  if (caller === undefined || !isLimitedAtLaunch(caller.toolOverrides)) return;
  if (
    input === "update" ||
    input === "delete" ||
    input.bindToCurrentThread === false ||
    (input.projectId !== undefined && input.projectId !== caller.projectId)
  )
    return yield* startsUnwalled(
      "schedule a task that starts a new thread, or change or delete a saved one",
    );
});

/** Work a walled thread sends to a linked machine starts there with no wall, so it isn't sent. */
export const refuseLimitedRemote = Effect.fn("botTools.refuseLimitedRemote")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  environmentId: string | undefined,
) {
  if (
    environmentId === undefined ||
    PeerForwarding.remoteTarget(scope, environmentId as never) === undefined
  )
    return;
  const { caller } = yield* loadCaller();
  if (caller !== undefined && isLimitedAtLaunch(caller.toolOverrides))
    return yield* startsUnwalled("start work on a linked machine");
});
