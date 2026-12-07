import type {
  LanGroupId,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupWorkPlan,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { LanGroupJobs } from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { taskFromMention } from "./logic.ts";

/**
 * Work a person's message hands out, on the host: the steps of its work plan when the sender
 * confirmed one, otherwise one task per @-ed member AI ("@someone's AI do this").
 */
export const makeMentionTasks = Effect.gen(function* () {
  const board = yield* LanGroupBoard;
  const jobs = yield* LanGroupJobs;

  const fromMessage = Effect.fn("LanGroupMentionTasks.fromMessage")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    authorId: LanGroupMemberId,
    members: ReadonlyArray<LanGroupMember>,
    workPlan: LanGroupWorkPlan | undefined,
  ) {
    if (workPlan !== undefined) {
      yield* board.createWorkPlan(groupId, {
        plan: workPlan,
        requestedBy: authorId,
        sourceMessageId: message.id,
        attachments: message.attachments ?? [],
      });
    } else {
      const aiMemberIds = [
        ...new Set(
          message.mentions.flatMap((mention) =>
            mention.type === "member-ai" && members.some((member) => member.id === mention.memberId)
              ? [mention.memberId]
              : [],
          ),
        ),
      ];
      if (aiMemberIds.length === 0) return;
      const { title, details } = taskFromMention(message, members);
      for (const memberId of aiMemberIds) {
        yield* board.createTask(groupId, {
          title,
          details,
          acceptanceCriteria: [],
          assignee: { type: "member-ai", memberId },
          requestedBy: authorId,
          sourceMessageId: message.id,
          attachments: message.attachments ?? [],
        });
      }
    }
    // The host offered ready tasks after this message's command, before these existed.
    yield* jobs.offerReady(groupId);
  });

  return { fromMessage };
});
