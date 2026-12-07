/**
 * URL schemes the desktop app registers with the OS. They differ from T3 Code's `t3code` so a
 * link meant for one app never opens the other.
 */
export const DESKTOP_PRODUCTION_SCHEME = "context-agent-desktop";
export const DESKTOP_DEVELOPMENT_SCHEME = "context-agent-desktop-dev";

export const desktopScheme = (development: boolean) =>
  development ? DESKTOP_DEVELOPMENT_SCHEME : DESKTOP_PRODUCTION_SCHEME;

/**
 * Matches the protocol of an app link on any channel: T3 Code's (`t3code:`, `t3code-dev:`, ...),
 * which its mobile app still uses, and this app's.
 */
export const appLinkSchemePattern = () =>
  new RegExp(`^(?:t3code|${DESKTOP_PRODUCTION_SCHEME})(?:-[a-z]+)?:$`);
