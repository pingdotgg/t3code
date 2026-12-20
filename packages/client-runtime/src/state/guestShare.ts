import type { GuestShareAccess, ThreadGuestShare } from "@t3tools/contracts/guestShare";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";

/** A server older than access levels ignores `view` and makes a link that can propose. */
export const guestLinkIgnoredViewOnly = (
  requested: GuestShareAccess,
  share: Pick<ThreadGuestShare, "access">,
) => requested === "view" && share.access !== "view";

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(config.managedPolicy, "connect") === undefined
  );
}

/**
 * Whether this client can make a guest link on a machine right now: connected, sharing offered,
 * and able to read the machine's T3 Connect link state. Unknown counts as no.
 */
export const canIssueGuestLink = (machine: {
  readonly connected: boolean;
  readonly sharingOffered: boolean;
  readonly canReadConnectLink: boolean;
}) => machine.connected && machine.sharingOffered && machine.canReadConnectLink;
