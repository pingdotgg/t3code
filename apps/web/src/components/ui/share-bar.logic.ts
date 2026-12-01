const mix = (color: string, percent: number) =>
  `color-mix(in oklab, ${color} ${percent}%, var(--background))`;

/** A share color: the foreground mixed into the background, so bars follow the theme. */
export const shareBarInk = (percent: number) => mix("var(--foreground)", percent);

// One lightness and chroma, hues ordered so neighbors contrast; no part outshouts another.
const CATEGORY_HUES = [255, 75, 170, 300, 25, 215, 135, 345];

/** A distinct, theme-neutral color for the `index`th category, cycling past the palette. */
export const shareBarCategory = (index: number) =>
  `oklch(0.7 0.13 ${CATEGORY_HUES[index % CATEGORY_HUES.length]})`;
