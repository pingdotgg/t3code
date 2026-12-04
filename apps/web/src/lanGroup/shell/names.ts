import type {
  LanGroupActor,
  LanGroupAiStatus,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupSnapshot,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

/** How people and AIs are called on every group screen, and in the @ picker. */
export function memberName(
  members: ReadonlyArray<LanGroupMember>,
  memberId: LanGroupMemberId,
  resolve: MessageResolver = m,
): string {
  return (
    members.find((member) => member.id === memberId)?.name ??
    resolve(msg("Former member", { $context: "someone no longer in the LAN group" }))
  );
}

export function groupAiName(resolve: MessageResolver = m): string {
  return resolve(msg("Group AI", { $context: "the AI that belongs to a LAN group" }));
}

export function memberAiName(name: string, resolve: MessageResolver = m): string {
  return resolve(msg("{name}'s AI", { name, $context: "a group member's own AI" }));
}

export function actorName(
  members: ReadonlyArray<LanGroupMember>,
  actor: LanGroupActor,
  resolve: MessageResolver = m,
): string {
  switch (actor.type) {
    case "member":
      return memberName(members, actor.memberId, resolve);
    case "group-ai":
      return groupAiName(resolve);
    case "member-ai":
      return memberAiName(memberName(members, actor.memberId, resolve), resolve);
    case "system":
      return "T3 Code";
  }
}

/**
 * The group AI runs on the owner's computer, so it is offline with the owner and working while
 * one of its tasks is under way.
 */
export function groupAiStatus(
  snapshot: Pick<LanGroupSnapshot, "group" | "members" | "tasks">,
): LanGroupAiStatus {
  const owner = snapshot.members.find((member) => member.id === snapshot.group.ownerMemberId);
  if (owner === undefined || !owner.online) return "offline";
  const working = snapshot.tasks.some(
    (task) =>
      task.assignee.type === "group-ai" &&
      task.column === "doing" &&
      (task.progress?.stage === "started" || task.progress?.stage === "pr-opened"),
  );
  return working ? "working" : "idle";
}

/** A member's AI is offline whenever its computer is. */
export function memberAiStatus(member: LanGroupMember): LanGroupAiStatus | null {
  if (member.ai === null) return null;
  return member.online ? member.ai.status : "offline";
}
