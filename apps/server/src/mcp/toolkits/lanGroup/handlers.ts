import {
  OrchestratorMcpFailure,
  type LanGroupAssignee,
  type LanGroupId,
  type LanGroupMember,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { LanGroupJobThreads } from "../../../lanGroup/ai/jobThreads.ts";
import { LanGroupClient } from "../../../lanGroup/ports/LanGroupClient.ts";
import { LanGroupUplink } from "../../../lanGroup/ports/LanGroupUplink.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LanGroupToolkit } from "./tools.ts";

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const MEMBERS_WAIT = Duration.seconds(10);

/** The group's members as this machine sees the group now. */
const membersOf = Effect.fn("mcp.lanGroupMembers")(function* (groupId: LanGroupId) {
  const client = yield* LanGroupClient;
  const head = yield* client.subscribe({ groupId }).pipe(
    Stream.filter((item) => item.type === "snapshot"),
    Stream.map((item) => item.snapshot.members),
    Stream.runHead,
    Effect.timeout(MEMBERS_WAIT),
    Effect.mapError(() => refuse("The group cannot be reached now. Try again later.")),
  );
  return Option.getOrElse(head, (): ReadonlyArray<LanGroupMember> => []);
});

type Target =
  | { readonly type: "group-ai" }
  | { readonly type: "member-ai" | "member"; readonly member: string };

const resolveTarget = Effect.fn("mcp.lanGroupTarget")(function* (
  groupId: LanGroupId,
  target: Target,
) {
  if (target.type === "group-ai") return { type: "group-ai" } satisfies LanGroupAssignee;
  const wanted = target.member.trim().toLowerCase();
  const members = yield* membersOf(groupId);
  const byId = members.find((entry) => entry.id === target.member.trim());
  const byName = members.filter((entry) => entry.name.trim().toLowerCase() === wanted);
  if (byId === undefined && byName.length > 1) {
    return yield* refuse(`Several members are called "${target.member}". Use the member's id.`);
  }
  const found = byId ?? byName[0];
  if (found === undefined) {
    return yield* refuse(
      `No member "${target.member}" in the group. Members: ${members.map((entry) => entry.name).join(", ")}.`,
    );
  }
  if (target.type === "member-ai" && found.ai === null) {
    return yield* refuse(`${found.name} has no AI in this group; hand it to them as a person.`);
  }
  return { type: target.type, memberId: found.id } satisfies LanGroupAssignee;
});

export const layer = McpToolAccess.toLayer(LanGroupToolkit, {
  lan_group_delegate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const jobThreads = yield* LanGroupJobThreads;
      const threadId = scope.thread?.threadId;
      const job = threadId === undefined ? null : yield* jobThreads.runningJob(threadId);
      if (job === null) {
        return yield* refuse(
          "This thread is not working on a LAN group task now, so it cannot hand out group work.",
        );
      }
      const assignee = yield* resolveTarget(job.groupId, input.target);
      const attachmentIds = input.attachmentIds ?? [];
      const own = new Set((job.attachments ?? []).map((attachment) => attachment.id));
      if (attachmentIds.some((id) => !own.has(id))) {
        return yield* refuse("Only files of your own task can be passed on.");
      }
      const command = {
        type: "job.delegate" as const,
        parentJobId: job.id,
        assignee,
        title: input.title,
        details: input.details ?? "",
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        afterParent: input.afterParent,
        ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
      };
      // The same call made again (a retry) names the same task, so the group creates it once.
      const digest = yield* Digest.Digest;
      // @effect-diagnostics-next-line globalJsonInEffect:off - plain data the schema already checked.
      const bytes = new TextEncoder().encode(JSON.stringify(command));
      const callId = Hex.encode(
        yield* digest
          .digest(Digest.sha256, bytes)
          .pipe(Effect.mapError(() => refuse("The task could not be handed out. Try again."))),
      );
      const uplink = yield* LanGroupUplink;
      const result = yield* uplink
        .send(job.groupId, { ...command, callId })
        .pipe(Effect.mapError((error) => refuse(error.message)));
      const taskId = result.taskIds?.[0];
      if (taskId === undefined) return yield* refuse("The group did not create the task.");
      return { taskId };
    }),
  ),
});
