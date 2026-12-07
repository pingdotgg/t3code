/**
 * fork: mobile-channel. The fork's own iOS app, installed beside the App Store one: its own
 * bundle id on team 458KZD965T, and its own Expo project (owner, slug, updates) so EAS builds
 * and over-the-air updates never touch upstream's. See mimen/t3code issue #4.
 */
export const FORK_MOBILE = {
  appName: "T3 Code (mimen)",
  scheme: "t3code-fork",
  bundleIdentifier: "com.mimen.t3code",
  appleTeamId: "458KZD965T",
  expoOwner: "mimen1994",
  expoSlug: "t3code-fork",
  expoProjectId: "91658657-4d6c-4460-829b-200cb16bce89",
} as const;
