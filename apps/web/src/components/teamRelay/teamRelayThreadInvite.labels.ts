import type { TeamRelayThreadInviteLevel } from "@t3tools/contracts/teamRelayChat";
import { msg, type useGT } from "gt-react";

/** What an invite lets people do, in the words the invite form and card use. */
export const INVITE_LEVEL_LABELS = {
  view: msg({ context: "thread invite level" })`View only`,
  comment: msg({ context: "thread invite level" })`View & comment`,
  prompt: msg({ context: "thread invite level" })`Can message agent`,
} as const satisfies Record<TeamRelayThreadInviteLevel, unknown>;

export const INVITE_LEVEL_DETAILS = {
  view: msg`Read the thread and its agent's work.`,
  comment: msg`Read the thread and comment on it.`,
  prompt: msg`Comment and send its agent prompts. The agent runs in your copy of The Hub, on your plan.`,
} as const satisfies Record<TeamRelayThreadInviteLevel, unknown>;

/** Seconds as the expiry menu names them. */
export function inviteExpiryLabel(seconds: number | null, gt: ReturnType<typeof useGT>): string {
  if (seconds === null) return gt`No expiry`;
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return days === 1 ? gt`24 hours` : gt`${{ days }} days`;
  }
  const hours = Math.round(seconds / 3600);
  return hours === 1 ? gt`1 hour` : gt`${{ hours }} hours`;
}
