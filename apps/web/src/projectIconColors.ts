import type {
  ProjectIconColor,
  ProjectIconHexColor,
  ProjectIconPresetColor,
} from "@t3tools/contracts";
import { parseProjectIconHexColor } from "@t3tools/shared/projectIconColor";
import { msg, type Msg } from "gt-react";
import type { CSSProperties } from "react";

export const PROJECT_ICON_COLORS: ReadonlyArray<{
  readonly value: ProjectIconPresetColor;
  readonly label: string | Msg;
  readonly className: string;
  readonly swatchClassName: string;
  /** The swatch shade, used to seed the custom colour field. */
  readonly hex: ProjectIconHexColor;
}> = [
  {
    value: "gray",
    label: msg({ context: "colour name, project icon colour" })`Gray`,
    className: "text-gray-600 dark:text-gray-400",
    swatchClassName: "bg-gray-500",
    hex: "#6b7280",
  },
  {
    value: "red",
    label: msg({ context: "colour name, project icon colour" })`Red`,
    className: "text-red-600 dark:text-red-400",
    swatchClassName: "bg-red-500",
    hex: "#ef4444",
  },
  {
    value: "orange",
    label: msg({ context: "colour name, project icon colour" })`Orange`,
    className: "text-orange-600 dark:text-orange-400",
    swatchClassName: "bg-orange-500",
    hex: "#f97316",
  },
  {
    value: "amber",
    label: msg({ context: "colour name, project icon colour" })`Amber`,
    className: "text-amber-600 dark:text-amber-400",
    swatchClassName: "bg-amber-500",
    hex: "#f59e0b",
  },
  {
    value: "yellow",
    label: msg({ context: "colour name, project icon colour" })`Yellow`,
    className: "text-yellow-600 dark:text-yellow-400",
    swatchClassName: "bg-yellow-500",
    hex: "#eab308",
  },
  {
    value: "lime",
    label: msg({ context: "colour name, project icon colour" })`Lime`,
    className: "text-lime-600 dark:text-lime-400",
    swatchClassName: "bg-lime-500",
    hex: "#84cc16",
  },
  {
    value: "green",
    label: msg({ context: "colour name, project icon colour" })`Green`,
    className: "text-green-600 dark:text-green-400",
    swatchClassName: "bg-green-500",
    hex: "#22c55e",
  },
  {
    value: "emerald",
    label: msg({ context: "colour name, project icon colour" })`Emerald`,
    className: "text-emerald-600 dark:text-emerald-400",
    swatchClassName: "bg-emerald-500",
    hex: "#10b981",
  },
  {
    value: "teal",
    label: msg({ context: "colour name, project icon colour" })`Teal`,
    className: "text-teal-600 dark:text-teal-400",
    swatchClassName: "bg-teal-500",
    hex: "#14b8a6",
  },
  {
    value: "cyan",
    label: msg({ context: "colour name, project icon colour" })`Cyan`,
    className: "text-cyan-600 dark:text-cyan-400",
    swatchClassName: "bg-cyan-500",
    hex: "#06b6d4",
  },
  {
    value: "sky",
    label: msg({ context: "colour name, project icon colour" })`Sky`,
    className: "text-sky-600 dark:text-sky-400",
    swatchClassName: "bg-sky-500",
    hex: "#0ea5e9",
  },
  {
    value: "blue",
    label: msg({ context: "colour name, project icon colour" })`Blue`,
    className: "text-blue-600 dark:text-blue-400",
    swatchClassName: "bg-blue-500",
    hex: "#3b82f6",
  },
  {
    value: "indigo",
    label: msg({ context: "colour name, project icon colour" })`Indigo`,
    className: "text-indigo-600 dark:text-indigo-400",
    swatchClassName: "bg-indigo-500",
    hex: "#6366f1",
  },
  {
    value: "violet",
    label: msg({ context: "colour name, project icon colour" })`Violet`,
    className: "text-violet-600 dark:text-violet-400",
    swatchClassName: "bg-violet-500",
    hex: "#8b5cf6",
  },
  {
    value: "purple",
    label: msg({ context: "colour name, project icon colour" })`Purple`,
    className: "text-purple-600 dark:text-purple-400",
    swatchClassName: "bg-purple-500",
    hex: "#a855f7",
  },
  {
    value: "fuchsia",
    label: msg({ context: "colour name, project icon colour" })`Fuchsia`,
    className: "text-fuchsia-600 dark:text-fuchsia-400",
    swatchClassName: "bg-fuchsia-500",
    hex: "#d946ef",
  },
  {
    value: "pink",
    label: msg({ context: "colour name, project icon colour" })`Pink`,
    className: "text-pink-600 dark:text-pink-400",
    swatchClassName: "bg-pink-500",
    hex: "#ec4899",
  },
  {
    value: "rose",
    label: msg({ context: "colour name, project icon colour" })`Rose`,
    className: "text-rose-600 dark:text-rose-400",
    swatchClassName: "bg-rose-500",
    hex: "#f43f5e",
  },
];

const PROJECT_ICON_COLOR_CLASSES = Object.fromEntries(
  PROJECT_ICON_COLORS.map(({ value, className }) => [value, className]),
) as Record<ProjectIconPresetColor, string>;

export function isProjectIconHexColor(color: ProjectIconColor): color is ProjectIconHexColor {
  return color.startsWith("#");
}

/** Theme-aware text colour for an icon. A custom hex is clamped per theme in `index.css`. */
export function projectIconColorProps(color: ProjectIconColor): {
  readonly className?: string;
  readonly style?: CSSProperties;
} {
  return isProjectIconHexColor(color)
    ? {
        className: "project-icon-custom-color",
        style: { "--project-icon-hex": color } as CSSProperties,
      }
    : { className: PROJECT_ICON_COLOR_CLASSES[color] };
}

/** The hex a colour shows as, for seeding the custom colour field. */
export function projectIconColorHex(color: ProjectIconColor): ProjectIconHexColor {
  if (isProjectIconHexColor(color)) return color;
  return PROJECT_ICON_COLORS.find((option) => option.value === color)?.hex ?? "#3b82f6";
}

export { parseProjectIconHexColor };
