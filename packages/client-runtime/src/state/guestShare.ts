import {
  GUEST_SHARE_DEFAULT_MINUTES,
  isGuestShareDurationMinutes,
  managedCapabilityDenial,
  type ThreadGuestShare,
  type GuestShareMode,
  type ServerConfig,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

export const GUEST_SHARE_MODES = [
  "read-only",
  "review",
  "direct",
  "full-access",
] as const satisfies readonly GuestShareMode[];

export const GUEST_SHARE_MODE_LABEL = {
  "read-only": msg("View only"),
  review: msg("Review each message"),
  direct: msg("Direct chat"),
  "full-access": msg("Full access"),
} as const;

export const GUEST_SHARE_MODE_DESCRIPTION = {
  "read-only": msg("Guests can follow the thread but cannot send messages."),
  review: msg("You decide which guest messages reach the agent."),
  direct: msg("Guests can message the agent when idle. You still handle approvals."),
  "full-access": msg(
    "The guest can direct the agent to run commands and edit files with your permissions. Only share with someone you trust.",
  ),
} as const;

export const GUEST_DURATION_UNITS = ["minutes", "hours", "days"] as const;
export type GuestDurationUnit = (typeof GUEST_DURATION_UNITS)[number];
export const GUEST_DURATION_UNIT_LABEL = {
  minutes: msg("Minutes"),
  hours: msg("Hours"),
  days: msg("Days"),
} as const;
export const GUEST_DURATION_LABEL = msg("Link duration");
export const GUEST_DURATION_ERROR = msg("Choose a duration from 1 minute to 30 days.");

export function guestDurationMinutes(raw: string, unit: GuestDurationUnit): number | null {
  const input = raw.trim();
  if (!/^[0-9]+$/.test(input)) return null;
  const minutes = Number(input) * ({ minutes: 1, hours: 60, days: 1440 } as const)[unit];
  return isGuestShareDurationMinutes(minutes) ? minutes : null;
}

export function guestLinkMatchesRequest(
  share: ThreadGuestShare,
  mode: GuestShareMode,
  durationMinutes: number,
): boolean {
  if ((share.mode ?? "review") !== mode || !isGuestShareDurationMinutes(durationMinutes))
    return false;
  const lifetime = Date.parse(share.expiresAt) - Date.parse(share.createdAt);
  const requested = durationMinutes * 60_000;
  // Earlier servers measured the fixed day from request start, before obtaining the thread lock.
  return (
    lifetime === requested ||
    (durationMinutes === GUEST_SHARE_DEFAULT_MINUTES &&
      mode !== "full-access" &&
      lifetime < requested &&
      lifetime >= requested - 60_000)
  );
}

export function getGuestFullAccessHint(canOperate: boolean, runtimeMode: string | undefined) {
  if (!canOperate) return msg("You need permission to run this thread.");
  if (runtimeMode !== "full-access")
    return msg("Switch this thread to Full access to enable this option.");
  return undefined;
}

export function getGuestDirectModeHint(canOperate: boolean, runtimeMode: string | undefined) {
  if (!canOperate) return msg("You need permission to run this thread.");
  if (runtimeMode !== "approval-required")
    return msg("Switch this thread to Supervised to enable direct chat.");
  return undefined;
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
