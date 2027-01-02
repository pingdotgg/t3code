import type { ProjectIconColor } from "@t3tools/contracts/project";

// The only raw Tailwind palette colours outside index.css: identity colours a user or the data
// picks (project icons, workflow chips), which semantic tokens can't express. Status and tone
// colours use the semantic tokens (success, warning, destructive, info, muted) instead.

/** A project icon's glyph colour, as apps/web's projectIconColors.ts. */
export const PROJECT_ICON_COLOR_CLASSES: Record<ProjectIconColor, string> = {
  gray: "text-gray-600 dark:text-gray-400",
  red: "text-red-600 dark:text-red-400",
  orange: "text-orange-600 dark:text-orange-400",
  amber: "text-amber-600 dark:text-amber-400",
  yellow: "text-yellow-600 dark:text-yellow-400",
  lime: "text-lime-600 dark:text-lime-400",
  green: "text-green-600 dark:text-green-400",
  emerald: "text-emerald-600 dark:text-emerald-400",
  teal: "text-teal-600 dark:text-teal-400",
  cyan: "text-cyan-600 dark:text-cyan-400",
  sky: "text-sky-600 dark:text-sky-400",
  blue: "text-blue-600 dark:text-blue-400",
  indigo: "text-indigo-600 dark:text-indigo-400",
  violet: "text-violet-600 dark:text-violet-400",
  purple: "text-purple-600 dark:text-purple-400",
  fuchsia: "text-fuchsia-600 dark:text-fuchsia-400",
  pink: "text-pink-600 dark:text-pink-400",
  rose: "text-rose-600 dark:text-rose-400",
};

/** A project monogram or badge tile: the glyph colour, with a 14% tint of it behind (apps/web's ProjectMonogram). */
export const PROJECT_ICON_BADGE_CLASSES: Record<ProjectIconColor, string> = {
  gray: "bg-current/14 text-gray-600 dark:text-gray-400",
  red: "bg-current/14 text-red-600 dark:text-red-400",
  orange: "bg-current/14 text-orange-600 dark:text-orange-400",
  amber: "bg-current/14 text-amber-600 dark:text-amber-400",
  yellow: "bg-current/14 text-yellow-600 dark:text-yellow-400",
  lime: "bg-current/14 text-lime-600 dark:text-lime-400",
  green: "bg-current/14 text-green-600 dark:text-green-400",
  emerald: "bg-current/14 text-emerald-600 dark:text-emerald-400",
  teal: "bg-current/14 text-teal-600 dark:text-teal-400",
  cyan: "bg-current/14 text-cyan-600 dark:text-cyan-400",
  sky: "bg-current/14 text-sky-600 dark:text-sky-400",
  blue: "bg-current/14 text-blue-600 dark:text-blue-400",
  indigo: "bg-current/14 text-indigo-600 dark:text-indigo-400",
  violet: "bg-current/14 text-violet-600 dark:text-violet-400",
  purple: "bg-current/14 text-purple-600 dark:text-purple-400",
  fuchsia: "bg-current/14 text-fuchsia-600 dark:text-fuchsia-400",
  pink: "bg-current/14 text-pink-600 dark:text-pink-400",
  rose: "bg-current/14 text-rose-600 dark:text-rose-400",
};

/** The solid colour chips in the project icon picker (apps/web's `swatchClassName`). */
export const PROJECT_ICON_SWATCH_CLASSES: Record<ProjectIconColor, string> = {
  gray: "bg-gray-500",
  red: "bg-red-500",
  orange: "bg-orange-500",
  amber: "bg-amber-500",
  yellow: "bg-yellow-500",
  lime: "bg-lime-500",
  green: "bg-green-500",
  emerald: "bg-emerald-500",
  teal: "bg-teal-500",
  cyan: "bg-cyan-500",
  sky: "bg-sky-500",
  blue: "bg-blue-500",
  indigo: "bg-indigo-500",
  violet: "bg-violet-500",
  purple: "bg-purple-500",
  fuchsia: "bg-fuchsia-500",
  pink: "bg-pink-500",
  rose: "bg-rose-500",
};

/** Categorical tints for identity chips (workflow kinds), indexed by a stable hash. */
export const IDENTITY_TONE_CLASSES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
] as const;
