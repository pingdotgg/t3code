import { TeamRelayError } from "@t3tools/contracts/teamRelay";

/** What a client hears when it asks for a Ping feature whose flag is off. */
export const turnedOff = new TeamRelayError({
  reason: "disabled",
  detail: "Turn this Ping feature on in Settings → Labs first.",
});
