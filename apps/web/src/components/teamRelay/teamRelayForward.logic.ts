import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type {
  TeamRelayChatChannel,
  TeamRelayChatOverview,
  TeamRelayChatPerson,
  TeamRelayForward,
} from "@t3tools/contracts/teamRelayChat";

import { channelTitle, otherPeople } from "./teamRelayChat.logic";

export type ForwardDestination =
  | {
      readonly _tag: "conversation";
      readonly channel: TeamRelayChatChannel;
      readonly title: string;
    }
  | { readonly _tag: "person"; readonly person: TeamRelayChatPerson };

/** Matches the server's `forwardOrigin`: only someone who knows the group id can find it. */
const originOf = (groupId: string, eventId: string) =>
  bytesToHex(sha256(new TextEncoder().encode(`${groupId}\n${eventId}`)));

/** The conversation holding a forward's original, when this person can read it. */
export function forwardOriginGroup(
  forward: Pick<TeamRelayForward, "id" | "origin">,
  overview: Pick<TeamRelayChatOverview, "channels">,
): string | null {
  return (
    overview.channels.find((channel) => originOf(channel.groupId, forward.id) === forward.origin)
      ?.groupId ?? null
  );
}

/**
 * Where this person can forward to: conversations they can post in (joined, not archived, not a
 * shared thread), then people they have no one-to-one DM with yet, which starts one.
 */
export function forwardDestinations(
  overview: TeamRelayChatOverview,
  filter: string,
): ReadonlyArray<ForwardDestination> {
  const query = filter.trim().toLowerCase();
  const matches = (text: string) => query === "" || text.toLowerCase().includes(query);
  const conversations = overview.channels.flatMap((channel): ForwardDestination[] => {
    if (!channel.member || channel.archived === true || channel.kind === "t3_thread") return [];
    const title = channelTitle(channel, overview);
    return matches(title) ? [{ _tag: "conversation", channel, title }] : [];
  });
  const withDm = new Set(
    overview.channels.flatMap((channel) =>
      channel.kind === "dm" && channel.member && channel.members.length === 2
        ? channel.members.filter((member) => member !== overview.me)
        : [],
    ),
  );
  const people = otherPeople(overview).flatMap((person): ForwardDestination[] =>
    !withDm.has(person.pubkey) && matches(person.displayName) ? [{ _tag: "person", person }] : [],
  );
  return [...conversations, ...people];
}
