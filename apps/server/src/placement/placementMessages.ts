import {
  type CommandId,
  MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PLACEMENT_COMPACTION_MESSAGE_ID_PREFIX } from "@t3tools/contracts/orchestrationV2";

const HANDOVER_COMPACTION_PREFIX = "placement-handover-compact:";

/** The message that has the agent go on with `runId`'s turn on the account it moves to. */
export const placementMoveMessageId = (threadId: ThreadId, runId: RunId) =>
  MessageId.make(`placement-move:${threadId}:${runId}`);

/** The same message, sent again after a limit stopped the queue that held it. */
export const placementHeldMoveMessageId = (threadId: ThreadId, runId: RunId) =>
  MessageId.make(`placement-move-held:${threadId}:${runId}`);

/** The message that has a delegate go on after `runId` failed, on its account or another. */
export const placementRestartMessageId = (threadId: ThreadId, runId: RunId) =>
  MessageId.make(`placement-restart:${threadId}:${runId}`);

/** The `/compact` after a turn whose account takes no next one. */
export const placementHandoverCompactionMessageId = (threadId: ThreadId, runId: RunId | null) =>
  MessageId.make(`${HANDOVER_COMPACTION_PREFIX}${threadId}:${runId}`);

const SWITCH_COMPACTION_PREFIX = "placement-switch-compact:";

/** The `/compact` on the account an idle thread leaves, ahead of the send `commandId` made. */
export const placementSwitchCompactionMessageId = (commandId: CommandId) =>
  MessageId.make(`${SWITCH_COMPACTION_PREFIX}${commandId}`);

export const isPlacementSwitchCompaction = (messageId: MessageId) =>
  messageId.startsWith(SWITCH_COMPACTION_PREFIX);

export const isPlacementCompactionMessage = (messageId: MessageId) =>
  messageId.startsWith(PLACEMENT_COMPACTION_MESSAGE_ID_PREFIX) ||
  messageId.startsWith(HANDOVER_COMPACTION_PREFIX);
