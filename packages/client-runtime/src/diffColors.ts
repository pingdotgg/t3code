import type { DiffColorScheme } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

export const DIFF_COLOR_SCHEMES: ReadonlyArray<{
  readonly scheme: DiffColorScheme;
  readonly label: string;
}> = [
  { scheme: "red-green", label: msg("Red & green") },
  { scheme: "blue-orange", label: msg("Blue & orange") },
];

/**
 * The colors blue and orange diffs use in place of a client's own, opaque because the native diff
 * views disagree on where a color keeps its alpha. Web derives the same ones in CSS.
 */
const BLUE_ORANGE = {
  light: {
    addBackground: "#e4eefe",
    deleteBackground: "#ffede0",
    addBar: "#155dfc",
    deleteBar: "#f54900",
    addText: "#155dfc",
    deleteText: "#f54900",
  },
  dark: {
    addBackground: "#122a47",
    deleteBackground: "#3d2510",
    addBar: "#51a2ff",
    deleteBar: "#ff8904",
    addText: "#51a2ff",
    deleteText: "#ff8904",
  },
} as const;

/** Null keeps the client's red and green. */
export const diffColorOverrides = (scheme: DiffColorScheme, appearance: "light" | "dark") =>
  scheme === "blue-orange" ? BLUE_ORANGE[appearance] : null;
