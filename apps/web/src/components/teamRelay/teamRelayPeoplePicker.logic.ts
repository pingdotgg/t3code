import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";

import { personKey } from "./teamRelayAvatar.logic";

/** Channels (not DMs) both this person and I are in, a hint to tell similar names apart. */
export function sharedChannelCount(
  overview: Pick<TeamRelayChatOverview, "channels" | "people">,
  pubkey: string,
) {
  const key = personKey(pubkey, overview.people);
  return overview.channels.filter(
    (channel) =>
      channel.member &&
      !channel.archived &&
      (channel.kind === "public" || channel.kind === "private") &&
      channel.members.some((member) => personKey(member, overview.people) === key),
  ).length;
}
