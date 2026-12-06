export interface StackedBarSegment {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  readonly color: string;
}

type StackedBarKind = "value" | "empty" | "reserved";

interface StackedBarRow {
  readonly label: string;
  readonly value: number;
  readonly kind: StackedBarKind;
}

const LINE = /^(?<label>.+?):\s*(?<value>\d+(?:\.\d+)?)\s*(?:\[(?<kind>empty|reserved)\])?$/;

/** The usage page's share ink: the foreground mixed into the background, so bars follow the theme. */
export const stackedBarInk = (percent: number) =>
  `color-mix(in oklab, var(--foreground) ${percent}%, var(--background))`;

// One lightness and chroma, hues ordered so neighbors contrast; no part outshouts another.
const CATEGORY_HUES = [255, 75, 170, 300, 25, 215, 135, 345];

/** A distinct, theme-neutral color for the `index`th value, cycling past the palette. */
export const stackedBarCategory = (index: number) =>
  `oklch(0.7 0.13 ${CATEGORY_HUES[index % CATEGORY_HUES.length]})`;

// Values take category colors in order; room stays neutral and faint.
const ROOM_INK = { reserved: 28, empty: 14 };

/**
 * Reads a ```stacked-bar fence: one `label: value` per line, in drawing order, where a trailing
 * `[empty]` marks room left and `[reserved]` room held back. Null unless every line is a row and
 * one has a value, so anything else renders as code.
 */
export function parseStackedBar(code: string): readonly StackedBarSegment[] | null {
  const rows = code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(parseRow);
  if (!rows.every((row): row is StackedBarRow => row !== null)) return null;
  if (!rows.some((row) => row.value > 0)) return null;

  let valueIndex = 0;
  return rows.map((row, index) => ({
    key: `${index}:${row.label}`,
    label: row.label,
    value: row.value,
    color:
      row.kind === "value" ? stackedBarCategory(valueIndex++) : stackedBarInk(ROOM_INK[row.kind]),
  }));
}

function parseRow(line: string): StackedBarRow | null {
  const groups = LINE.exec(line)?.groups;
  if (!groups?.label || !groups.value) return null;
  return {
    label: groups.label.trim(),
    value: Number(groups.value),
    kind: (groups.kind as StackedBarKind | undefined) ?? "value",
  };
}
