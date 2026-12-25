import { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";

import { groupIconColorLabels } from "./threadGroupEditor.ts";

const PER_ROW = 6;
const SWATCHES = ProjectIconColor.literals.map((name) => ({
  color: PROJECT_ICON_COLORS[name],
  label: groupIconColorLabels[name],
}));

/** The colors to offer where the system has no color picker. */
export const COLOR_SWATCH_ROWS = Array.from(
  { length: Math.ceil(SWATCHES.length / PER_ROW) },
  (_, row) => SWATCHES.slice(row * PER_ROW, (row + 1) * PER_ROW),
);

/** What was typed as `#rrggbb`, with or without the `#`. Null while it is not a color. */
export function typedHexColor(text: string): string | null {
  const digits = /^#?([\da-f]{6})$/i.exec(text.trim())?.[1];
  return digits === undefined ? null : `#${digits.toLowerCase()}`;
}

/** Whether more typing can still make it a color. */
export const canBecomeHexColor = (text: string): boolean => /^#?[\da-f]{0,6}$/i.test(text.trim());
