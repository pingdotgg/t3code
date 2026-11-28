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

// Project chips: Tailwind 100/700 pairs in light, 950/300 in dark.
const chipPalette = [
  { light: ["#d0fae5", "#007a55"], dark: ["#002c22", "#5ee9b5"] },
  { light: ["#ffedd4", "#ca3500"], dark: ["#441306", "#ffb86a"] },
  { light: ["#dbeafe", "#1447e6"], dark: ["#162456", "#8ec5ff"] },
  { light: ["#f3e8ff", "#8200db"], dark: ["#3c0366", "#dab2ff"] },
  { light: ["#fce7f3", "#c6005c"], dark: ["#510424", "#fda5d5"] },
  { light: ["#cefafe", "#007595"], dark: ["#053345", "#53eafd"] },
] as const;

export function useChipColors(seed: string): { background: string; foreground: string } {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  const [background, foreground] = chipPalette[Math.abs(hash) % chipPalette.length]![scheme];
  return { background, foreground };
}
