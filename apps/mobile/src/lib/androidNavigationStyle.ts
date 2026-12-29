export type AndroidNavigationStyle = "one-ui" | "material";

/** Split views offer a Material rail or floating One UI controls. */
export function resolveAndroidNavigationStyle(
  preference: AndroidNavigationStyle | undefined,
  previewEnabled: boolean,
): AndroidNavigationStyle {
  return preference ?? (previewEnabled ? "one-ui" : "material");
}

export function canOpenPlaces(usesSplitView: boolean, route: string | undefined) {
  return !usesSplitView && (route === "Home" || route === "Settings");
}
