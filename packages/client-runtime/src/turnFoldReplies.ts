import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { NON_WORK_TURN_ITEM_TYPES } from "@t3tools/shared/turnFoldReplies";

export {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectTurnFoldSteerAnswerIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/shared/turnFoldReplies";

/** Zen sees the whole timeline, so a notification can also be the start of another run. */
export function createZenSteerTracker(answers: Set<MessageId>) {
  let runId: RunId | null = null;
  let awaitingReply = false;
  let candidate: MessageId | null = null;

  return {
    user(steer: boolean, run: RunId | null) {
      runId = run;
      awaitingReply = steer;
      candidate = null;
    },
    reply(id: MessageId, run: RunId | null) {
      const sameRun = runId === null || run === null || run === runId;
      if (sameRun && candidate !== null) answers.add(candidate);
      candidate = sameRun && awaitingReply ? id : null;
      runId = run;
      awaitingReply = false;
    },
    activity(type?: OrchestrationV2TurnItem["type"], run?: RunId | null) {
      if (type === "notification" && (run == null || run !== runId)) {
        awaitingReply = false;
      } else if (type !== undefined && NON_WORK_TURN_ITEM_TYPES.has(type)) {
        return;
      }
      candidate = null;
    },
  };
}
