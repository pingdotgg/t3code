export type AndroidNavigationStyle = "one-ui" | "material";

/**
 * The docked bar sits in layout flow, so the thread list ends above it. The floating One UI bar
 * draws over the list, on top of its last rows, the compose button and the status banner, so it
 * is opt-in (Settings, Appearance) rather than the default on Samsung phones.
 */
export function resolveAndroidNavigationStyle(
  preference: AndroidNavigationStyle | undefined,
  previewEnabled: boolean,
): AndroidNavigationStyle {
  return preference ?? (previewEnabled ? "one-ui" : "material");
}
