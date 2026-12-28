import {
  TEAM_RELAY_THREAD_INVITE_LEVELS,
  TEAM_RELAY_THREAD_INVITE_MAX_SECONDS,
  TEAM_RELAY_THREAD_INVITE_PROMPT_CHANNEL_MAX_SECONDS,
  type TeamRelayChatChannel,
  type TeamRelayChatMessage,
  type TeamRelayThreadActivityEntry,
  type TeamRelayThreadInvite,
  type TeamRelayThreadInviteLevel,
} from "@t3tools/contracts/teamRelayChat";

/**
 * Thread invites as every client shows them: the invite card's state for the person looking, and
 * the choices the invite form offers. No I/O.
 */

export type ThreadInviteCardState =
  /** The person who sent it. */
  | { readonly kind: "owner" }
  /** Has access now. */
  | { readonly kind: "joined"; readonly groupId: string }
  /** Asked to join; the owner's copy of The Hub hasn't answered yet (it may be offline). */
  | { readonly kind: "pending" }
  | { readonly kind: "open" }
  | { readonly kind: "refused"; readonly reason: string | null }
  /** Not among the invite's people: the card hides the title. */
  | { readonly kind: "not_invited" }
  | { readonly kind: "expired" }
  | { readonly kind: "revoked" }
  | { readonly kind: "removed" }
  | { readonly kind: "deleted"; readonly joined: boolean };

export function threadInviteCardState(input: {
  readonly message: Pick<TeamRelayChatMessage, "author">;
  readonly invite: TeamRelayThreadInvite;
  readonly mine: ReadonlySet<string>;
  readonly channels: ReadonlyArray<TeamRelayChatChannel>;
  /** Seconds since the epoch. */
  readonly now: number;
}): ThreadInviteCardState {
  const { invite, mine } = input;
  if (mine.has(input.message.author)) return { kind: "owner" };
  const thread = input.channels.find(
    (channel) => channel.groupId === invite.groupId && channel.level !== undefined,
  );
  if (thread?.threadDeleted || invite.state === "deleted")
    return { kind: "deleted", joined: thread !== undefined };
  if (thread) return { kind: "joined", groupId: thread.groupId };
  const mineRedemptions = invite.redemptions.filter((r) => mine.has(r.pubkey));
  if (mineRedemptions.some((r) => r.outcome === "removed")) return { kind: "removed" };
  if (invite.state === "revoked") return { kind: "revoked" };
  if (!invite.invitees.some((key) => mine.has(key))) return { kind: "not_invited" };
  if (invite.expiresAt !== null && input.now > invite.expiresAt) return { kind: "expired" };
  if (mineRedemptions.some((r) => r.requestedAt !== undefined && r.outcome === undefined))
    return { kind: "pending" };
  const refused = mineRedemptions.find((r) => r.outcome === "refused");
  // Joined before but not in now: they left, and may join again.
  if (refused && !mineRedemptions.some((r) => r.outcome === "joined"))
    return { kind: "refused", reason: refused.reason ?? null };
  return { kind: "open" };
}

export type ThreadInviteConversationKind = "one_to_one" | "group_dm" | "channel";

export function threadInviteConversationKind(
  channel: Pick<TeamRelayChatChannel, "kind" | "members">,
): ThreadInviteConversationKind {
  if (channel.kind === "dm") return channel.members.length <= 2 ? "one_to_one" : "group_dm";
  return "channel";
}

/** The levels the form offers: never `suggest` (no host support) or `full` (held back). */
export const threadInviteLevels = (): ReadonlyArray<TeamRelayThreadInviteLevel> =>
  TEAM_RELAY_THREAD_INVITE_LEVELS;

/** A 1:1 DM starts at View & comment; everywhere else at View only. */
export const defaultThreadInviteLevel = (
  kind: ThreadInviteConversationKind,
): TeamRelayThreadInviteLevel => (kind === "one_to_one" ? "comment" : "view");

export type ThreadInviteExpiry = { readonly seconds: number | null };

const HOUR = 60 * 60;

/**
 * Expiry choices and the default: 7 days, or 24 hours for a channel-wide invite to message the
 * agent, and "no expiry" only in a 1:1 DM.
 */
export function threadInviteExpiryOptions(input: {
  readonly kind: ThreadInviteConversationKind;
  readonly everyone: boolean;
  readonly level: TeamRelayThreadInviteLevel;
}): { readonly options: ReadonlyArray<number | null>; readonly defaultSeconds: number | null } {
  const channelPrompt = input.kind === "channel" && input.everyone && input.level === "prompt";
  const max = channelPrompt
    ? TEAM_RELAY_THREAD_INVITE_PROMPT_CHANNEL_MAX_SECONDS
    : TEAM_RELAY_THREAD_INVITE_MAX_SECONDS;
  const options: Array<number | null> = [HOUR, 24 * HOUR, 7 * 24 * HOUR].filter((s) => s <= max);
  if (input.kind === "one_to_one") options.push(null);
  return { options, defaultSeconds: max };
}

/**
 * Whether the thread's owner has The Hub running now: the newest host heartbeat seen live, else
 * what the overview said.
 */
export function threadHostOnline(input: {
  readonly channel: Pick<TeamRelayChatChannel, "hostOnline" | "threadDeleted"> | undefined;
  readonly activity: ReadonlyArray<TeamRelayThreadActivityEntry>;
  readonly now: number;
}): boolean | undefined {
  if (input.channel?.threadDeleted) return false;
  let newest: TeamRelayThreadActivityEntry | undefined;
  for (const entry of input.activity)
    if (entry.activity._tag === "host" && (!newest || entry.createdAt >= newest.createdAt))
      newest = entry;
  if (newest?.activity._tag === "host") {
    if (newest.activity.status === "deleted") return false;
    return (newest.activity.until ?? 0) > input.now;
  }
  return input.channel?.hostOnline;
}

/** Host heartbeats are not timeline items. */
export const isTimelineActivity = (entry: TeamRelayThreadActivityEntry) =>
  entry.activity._tag !== "host";
