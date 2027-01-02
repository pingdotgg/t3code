import type { RunId } from "@t3tools/contracts/baseSchemas";
import { isSubstantiveReply, type TurnFoldReplyEntry } from "@t3tools/shared/turnFoldReplies";

export {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  selectSupersededWakeAnswerIds,
  selectTurnFoldSteerAnswerIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/shared/turnFoldReplies";

/** Match wakes to the launching run first. A visible answer starts a new fold for the next
 * wake, and subsequent brief updates belong to that fold until another answer. */
export function wakeFoldTargets<Entry>(
  groups: ReadonlyMap<
    RunId,
    {
      entries: ReadonlyArray<Entry>;
      wakeSegments: ReadonlyArray<{ startIndex: number; runId: RunId }>;
    }
  >,
  retained: ReadonlySet<string>,
  replyFor: (entry: Entry) => TurnFoldReplyEntry | null,
) {
  const targets = new Map<RunId, RunId>();
  for (const [runId, group] of groups) {
    let target = runId;
    let start = 0;
    for (const wake of group.wakeSegments) {
      for (let index = wake.startIndex - 1; index >= start; index--) {
        const reply = replyFor(group.entries[index]!);
        if (reply?.kind !== "assistant" || reply.delivery === "async") continue;
        if (
          retained.has(reply.id) &&
          (reply.phase === "final_answer" || reply.hasAttachments || isSubstantiveReply(reply))
        ) {
          target = wake.runId;
        }
        break;
      }
      if (target !== runId) targets.set(wake.runId, target);
      start = wake.startIndex;
    }
  }
  return targets;
}
