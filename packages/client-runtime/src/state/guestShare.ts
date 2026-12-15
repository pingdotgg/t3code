import {
  managedCapabilityDenial,
  type GuestSharePermission,
  type ThreadGuestShare,
  type ServerConfig,
} from "@t3tools/contracts";

import { type M, msg, mSource } from "gt-i18n";

export const guestShareNotice = msg(
  "The guest can see this thread, including command output and the agent's reasoning.",
);
export const guestPermissionLabels = {
  view: msg("View only"),
  approval: msg("Require approval"),
  trusted: msg("Trusted guest"),
};
export const guestPermissionDescriptions = {
  view: msg("The guest can follow the thread but can’t send messages."),
  approval: msg("You approve each message before it reaches the agent."),
  trusted: msg("Messages go directly to the agent with this thread’s permissions."),
};

export function activeGuestShareLabel(share: ThreadGuestShare, resolve: M = mSource): string {
  const status =
    share.guestName === null
      ? resolve(msg("Guest link active"))
      : resolve(msg`${{ guestName: share.guestName }} is a guest`);
  const permission = share.permission ?? "approval";
  return permission === "approval"
    ? status
    : `${status} · ${resolve(guestPermissionLabels[permission])}`;
}

const approvalOnly = ["approval"] as const;
const withoutDirectSends = ["view", "approval"] as const;
const allPermissions = ["view", "approval", "trusted"] as const;

export function guestSharePermissions(
  supportsPermissions: boolean | undefined,
  canOperate: boolean,
): readonly GuestSharePermission[] {
  if (!supportsPermissions) return approvalOnly;
  return canOperate ? allPermissions : withoutDirectSends;
}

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
