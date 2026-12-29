import { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";

import { groupIconColorLabels } from "./threadGroupEditor.ts";

export { canBecomeHexColor, shortHexColor, typedHexColor } from "./hexColor.ts";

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
