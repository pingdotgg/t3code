import type { ModelSummary } from "./load.ts";

/**
 * The model's bounding box as `124 × 80 × 92 mm`, converted from the file's units: millimetres
 * below ten metres, metres above. OBJ has no units, so its raw values show without one.
 */
export function formatModelDimensions(summary: ModelSummary, locale?: string): string {
  const perUnit = summary.millimetresPerUnit;
  const largest = Math.max(...summary.size) * (perUnit ?? 1);
  const metres = perUnit !== null && largest >= 10_000;
  const scale = perUnit === null ? 1 : metres ? perUnit / 1000 : perUnit;
  const unit = perUnit === null ? "" : metres ? " m" : " mm";
  const values = summary.size.map((value) => {
    const scaled = value * scale;
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(scaled);
  });
  return `${values.join(" × ")}${unit}`;
}

export function formatModelTriangles(triangles: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 })
    .format(triangles)
    .toLowerCase();
}
