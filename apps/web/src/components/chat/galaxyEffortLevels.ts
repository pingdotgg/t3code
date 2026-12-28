import { msg } from "gt-react";

/** Self-contained 5-point rounded star path in a 504×480 box centered at (512, 505). */
export const GALAXY_STAR_PATH =
  "M477 323 Q512 266 547 323 L580 377 Q599 408 634 416 L695 431 Q762 447 717 500 L677 548 Q654 575 657 611 L662 673 Q667 742 603 716 L545 692 Q512 678 479 692 L421 716 Q357 742 362 673 L367 611 Q370 575 347 548 L307 500 Q262 447 329 431 L390 416 Q425 408 444 377 Z";

const namedLevels: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 0,
  low: 0,
  medium: 1,
  moderate: 1,
  high: 2,
  xhigh: 3,
  extrahigh: 3,
  veryhigh: 3,
  max: 4,
  maximum: 4,
  extreme: 4,
  ultrathink: 4,
};

export const GALAXY_EFFORT_LABELS = [
  msg({ context: "galaxy effort tier" })`Low`,
  msg({ context: "galaxy effort tier" })`Medium`,
  msg({ context: "galaxy effort tier" })`High`,
  msg({ context: "galaxy effort tier" })`Extra high`,
  msg({ context: "galaxy effort tier" })`Extreme`,
] as const;

export function namedGalaxyEffortLevel(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const key = value.toLowerCase().replace(/[\s_-]+/g, "");
  return Object.hasOwn(namedLevels, key) ? namedLevels[key] : undefined;
}

export function galaxyEffortLevel(
  choices: readonly { readonly id: string }[],
  selectedIndex: number,
): number {
  const index = Math.min(Math.max(0, selectedIndex), Math.max(0, choices.length - 1));
  return (
    namedGalaxyEffortLevel(choices[index]?.id) ??
    Math.round((index * 4) / Math.max(1, choices.length - 1))
  );
}

/** Maps provider choices to monotonic 0..4 visual stops on the 5-tier cosmic power curve. */
export function galaxyEffortStops(choices: readonly { readonly id: string }[]): number[] {
  const mapped = choices.map((_, index) => galaxyEffortLevel(choices, index));
  return mapped.every((level, index) => index === 0 || level > mapped[index - 1]!)
    ? mapped
    : choices.map((_, index) => Math.round((index * 4) / Math.max(1, choices.length - 1)));
}
