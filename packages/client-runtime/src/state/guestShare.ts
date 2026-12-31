import {
  isManagedSettingPath,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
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

export interface GuestSharingControlState {
  /** Whether at least one selected target currently has guest sharing enabled. */
  readonly anyEnabled: boolean;
  /** Whether enabling guest sharing is allowed (signed in and not blocked by a Connect policy). */
  readonly canTurnOn: boolean;
  /**
   * Show the T3 Connect sign-in button instead of the switch only while signed out, nothing is
   * currently enabled to turn off, and no organization policy already blocks the setting.
   */
  readonly showSignIn: boolean;
}

export function resolveGuestSharingControlState(input: {
  readonly signedOut: boolean;
  readonly currentEnabled: boolean;
  readonly targetEnabledValues: ReadonlyArray<boolean>;
  readonly connectDenied: boolean;
  readonly managedPolicies: ReadonlyArray<ManagedPolicySummary | undefined>;
}): GuestSharingControlState {
  const anyEnabled = input.currentEnabled || input.targetEnabledValues.some(Boolean);
  const canTurnOn = !input.signedOut && !input.connectDenied;
  const settingManagedLocked = input.managedPolicies.some((policy) =>
    isManagedSettingPath(policy, "guestSharingEnabled"),
  );
  return {
    anyEnabled,
    canTurnOn,
    showSignIn: input.signedOut && !anyEnabled && !input.connectDenied && !settingManagedLocked,
  };
}

/**
 * Turning guest sharing off always remains allowed. When turning it on is blocked (signed out or
 * denied by policy), toggling a mixed or enabled switch disables instead of enabling.
 */
export function nextGuestSharingEnabledValue(checked: boolean, canTurnOn: boolean): boolean {
  return canTurnOn ? checked : false;
}
