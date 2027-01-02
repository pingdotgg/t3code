import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";

export const END_TO_END_ENCRYPTION_DOCS_URL =
  "https://github.com/pingdotgg/t3code/blob/main/docs/user/end-to-end-encryption.md";

/** The switch being turned on; the other one is what may give way. */
export type GuestLinksEncryptionSwitch = "require-encryption" | "guest-links";

type Settings = Pick<ServerSettings, "guestSharingEnabled" | "requireEncryptedConnections">;

/**
 * Guest links open in a plain browser, which can't run the tunnel, so they stay readable by the
 * relay even with Require encryption on. Turning either on while the other is on asks first.
 */
export function guestLinksEncryptionConflict(
  turningOn: GuestLinksEncryptionSwitch,
  settings: Settings,
): boolean {
  return turningOn === "guest-links"
    ? settings.requireEncryptedConnections
    : settings.guestSharingEnabled;
}

export function guestLinksEncryptionPatch(
  turningOn: GuestLinksEncryptionSwitch,
  choice: "keep-both" | "turn-off-other",
): ServerSettingsPatch {
  const keepOther = choice === "keep-both";
  return turningOn === "guest-links"
    ? {
        guestSharingEnabled: true,
        ...(keepOther ? {} : { requireEncryptedConnections: false }),
      }
    : {
        requireEncryptedConnections: true,
        ...(keepOther ? {} : { guestSharingEnabled: false }),
      };
}
