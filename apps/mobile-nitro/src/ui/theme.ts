import { ProjectIconColor } from "@t3tools/contracts";
import { useColorScheme } from "react-nitro-renderer";

// Values from apps/mobile/generated-uniwind-themes.css so both apps read the same.
const light = {
  screen: "#fcfcfc",
  screenClear: "#fcfcfc00",
  card: "#ffffff",
  groupedCard: "#f4f4f5",
  foreground: "#27272a",
  secondary: "#6f6f79",
  tertiary: "#a1a1aa",
  border: "#e4e4e7",
  separator: "rgba(228, 228, 231, 0.9)",
  // apps/mobile shadow-adaptive-black-a15-a35 under the composer.
  composerShadow: "rgba(0, 0, 0, 0.15)",
  composerSendDisabled: "rgba(0, 0, 0, 0.09)",
  subtle: "#fafafa",
  warningBackground: "#fcf4e8",
  warningBorder: "rgba(254, 154, 0, 0.32)",
  warningForeground: "#bb4d00",
  primary: "#1b4ed8",
  primaryForeground: "#ffffff",
  userBubble: "#efeff1",
  codeBackground: "#ffffff",
  done: "#007a55",
  working: "#0084d1",
  warning: "#bb4d00",
  danger: "#c10007",
  online: "#009966",
  merged: "#7f22fe",
  // Code block token colors from apps/mobile's EnrichedMarkdownText (GitHub's palette).
  syntax: {
    keyword: "#cf222e",
    string: "#0a3069",
    number: "#0550ae",
    constant: "#0550ae",
    comment: "#6e7781",
    function: "#8250df",
    type: "#953800",
    property: "#0550ae",
    tag: "#116329",
    attribute: "#0550ae",
  },
};

const dark: typeof light = {
  screen: "#0a0a0a",
  screenClear: "#0a0a0a00",
  card: "#111111",
  groupedCard: "#1a1b1b",
  foreground: "#f5f5f5",
  secondary: "#838383",
  tertiary: "#5c5c5c",
  border: "#262626",
  separator: "rgba(38, 38, 38, 0.9)",
  composerShadow: "rgba(0, 0, 0, 0.35)",
  composerSendDisabled: "rgba(255, 255, 255, 0.14)",
  subtle: "#111111",
  warningBackground: "#312108",
  warningBorder: "rgba(254, 154, 0, 0.32)",
  warningForeground: "#ffb900",
  primary: "#346bf1",
  primaryForeground: "#ffffff",
  userBubble: "#1c1c1c",
  codeBackground: "#111111",
  done: "#5ee9b5",
  working: "#00bcff",
  warning: "#ffb86a",
  danger: "#ff6467",
  online: "#00d492",
  merged: "#a684ff",
  syntax: {
    keyword: "#ff7b72",
    string: "#a5d6ff",
    number: "#79c0ff",
    constant: "#79c0ff",
    comment: "#8b949e",
    function: "#d2a8ff",
    type: "#ffa657",
    property: "#79c0ff",
    tag: "#7ee787",
    attribute: "#79c0ff",
  },
};

export type Theme = typeof light;

export function useTheme(): Theme {
  return useColorScheme() === "dark" ? dark : light;
}

// apps/mobile's project monogram colors: Tailwind 500, on a 15% tint of itself.
const PROJECT_ICON_COLORS: Record<ProjectIconColor, string> = {
  gray: "#6b7280",
  red: "#ef4444",
  orange: "#f97316",
  amber: "#f59e0b",
  yellow: "#eab308",
  lime: "#84cc16",
  green: "#22c55e",
  emerald: "#10b981",
  teal: "#14b8a6",
  cyan: "#06b6d4",
  sky: "#0ea5e9",
  blue: "#3b82f6",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  purple: "#a855f7",
  fuchsia: "#d946ef",
  pink: "#ec4899",
  rose: "#f43f5e",
};

/** apps/mobile's projectMonogramColor: a stable hue from the project's name. */
function projectMonogramColor(title: string): ProjectIconColor {
  const seed = title.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

export function projectChipColors(
  title: string,
  color?: ProjectIconColor,
): { background: string; foreground: string } {
  const foreground = PROJECT_ICON_COLORS[color ?? projectMonogramColor(title)];
  return { background: `${foreground}26`, foreground };
}
