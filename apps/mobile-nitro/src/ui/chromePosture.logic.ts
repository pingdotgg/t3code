export type IOSChromePosture =
  | "phone"
  | "pad"
  | "duo-folded"
  | "duo-unfolded-portrait"
  | "duo-unfolded-landscape";

export function parseIOSChromePosture(raw: string): IOSChromePosture {
  switch (raw) {
    case "pad":
    case "duo-folded":
    case "duo-unfolded-portrait":
    case "duo-unfolded-landscape":
      return raw;
    default:
      return "phone";
  }
}

export function isDuoUnfoldedPosture(posture: IOSChromePosture): boolean {
  return posture === "duo-unfolded-portrait" || posture === "duo-unfolded-landscape";
}

/**
 * Matches apps/mobile's ComposerSurface `useComposerChrome`: large 62 pt / r31 controls on iPad
 * and Duo unfolded portrait (where the sidebar tab picker sits), regular 52 pt / r26 controls on
 * phone, Duo folded, and Duo unfolded landscape (where UIKit uses its vertical rail).
 */
export function usesLargeIOSComposerControls(
  posture: IOSChromePosture,
  splitExpanded: boolean,
): boolean {
  if (posture === "pad") return true;
  if (posture === "duo-unfolded-portrait") return true;
  if (posture === "duo-unfolded-landscape" || posture === "duo-folded") return false;
  return splitExpanded;
}
