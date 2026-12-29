import { teamRelayBotState, type TeamRelayBot } from "@t3tools/contracts/teamRelay";

/**
 * The bots one person may message: live team bots, and their own live personal bots. The relay's
 * bot list shows an Admin every bot, and its profile list can show an Admin every bot's profile,
 * for the admin pages. A people picker or a contact list must never be built from that.
 *
 * Without a known person id (the identity lookup failed), only live team bots qualify.
 */
export function messageableBotPubkeys(
  bots: ReadonlyArray<TeamRelayBot>,
  personId: string | undefined,
): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const bot of bots) {
    if (teamRelayBotState(bot) !== "live") continue;
    if (bot.kind === "team" || (personId !== undefined && bot.ownerId === personId))
      allowed.add(bot.pubkey);
  }
  return allowed;
}
