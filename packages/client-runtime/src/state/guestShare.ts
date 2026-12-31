import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";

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
 * What the guest sharing setting offers for the selected environments. Turning it on needs
 * T3 Connect; turning it off never does, so sign-in only replaces the switch when all are off.
 */
export function resolveGuestSharingControl(input: {
  readonly signedOut: boolean;
  readonly connectDenied: boolean;
  readonly enabledByEnvironment: ReadonlyArray<boolean>;
}) {
  const anyEnabled = input.enabledByEnvironment.includes(true);
  return {
    anyEnabled,
    canTurnOn: !input.signedOut && !input.connectDenied,
    offerSignIn: input.signedOut && !anyEnabled,
  };
}
