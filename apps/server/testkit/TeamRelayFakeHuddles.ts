import { tagValue, tagValues, type NostrEvent } from "../src/teamRelay/nostr.ts";

/** team-relay's rules for kind 20010 (presence.ts there), or null when it takes the event. */
export const refuseHuddleSignal = (event: NostrEvent, isMember: (pubkey: string) => boolean) => {
  const type = tagValue(event, "type") ?? "";
  const to = tagValues(event, "p");
  if (Buffer.byteLength(JSON.stringify(event)) > 7_500)
    return "invalid: a huddle signal is too big";
  if (["h", "huddle", "type", "expiration"].some((name) => tagValues(event, name).length !== 1))
    return "invalid: a huddle signal needs one of each tag";
  if (to.length > 1 || (["offer", "answer", "candidate"].includes(type) && to.length === 0))
    return "invalid: a huddle signal names one person";
  if (!isMember(event.pubkey)) return "restricted: join the channel to huddle in it";
  return to.every(isMember) ? null : "invalid: p must be an active key of a channel member";
};
