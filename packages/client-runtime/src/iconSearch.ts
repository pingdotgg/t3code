import type { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";

const ICON_SEARCH_LIMIT = 60;

export function searchIconNames(
  names: ReadonlyArray<string>,
  query: string,
  limit = ICON_SEARCH_LIMIT,
): ReadonlyArray<string> | undefined {
  // Kebab-cased Lucide names split dimensions after the x: Grid2x2 is "grid-2x-2".
  const filter = query
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, "-")
    .replaceAll(/(\d)x(?=\d)/g, "$1x-");
  if (!filter) return undefined;
  const matches = names.includes(filter) ? [filter] : [];
  for (const name of names) {
    if (matches.length === limit) break;
    if (name !== filter && name.includes(filter)) matches.push(name);
  }
  return matches;
}

/** A named fallback for clients that do not have this device’s custom shade. */
export function nearestIconColor(hex: string): ProjectIconColor {
  const channels = (value: string) =>
    [1, 3, 5].map((i) => Number.parseInt(value.slice(i, i + 2), 16));
  const [r = 0, g = 0, b = 0] = channels(hex);
  if (Math.max(r, g, b) - Math.min(r, g, b) < 20) return "gray";
  let best: ProjectIconColor = "gray";
  let distance = Infinity;
  for (const name of Object.keys(PROJECT_ICON_COLORS) as ProjectIconColor[]) {
    const [red = 0, green = 0, blue = 0] = channels(PROJECT_ICON_COLORS[name]);
    const d = (r - red) ** 2 + (g - green) ** 2 + (b - blue) ** 2;
    if (d < distance) {
      best = name;
      distance = d;
    }
  }
  return best;
}

type EmojiEntry = {
  readonly emoji: string;
  readonly version: number;
  readonly label: string;
  readonly tags?: readonly string[];
  readonly order?: number;
};
let emojiData: Promise<readonly EmojiEntry[]> | undefined;

export function loadIconEmoji() {
  emojiData ??= import("emojibase-data/en/data.json")
    .then(({ default: data }: { default: readonly EmojiEntry[] }) =>
      // Newer sequences can render as separate glyphs or missing boxes on older system fonts.
      data.filter((entry) => entry.order !== undefined && entry.version <= 15.1),
    )
    .catch(() => []);
  return emojiData;
}

export function searchIconEmoji(
  entries: readonly EmojiEntry[],
  query: string,
  suggestions: readonly { value: string; label: string }[],
) {
  const filter = query.trim().toLowerCase();
  const matches = new Map<string, string>();
  for (const { value, label } of suggestions) {
    if (label.toLowerCase().includes(filter)) matches.set(value, label);
  }
  for (const { emoji, label, tags } of entries) {
    if (matches.has(emoji)) continue;
    if (!filter || label.includes(filter) || tags?.some((tag) => tag.includes(filter)))
      matches.set(emoji, label);
  }
  return Array.from(matches, ([value, label]) => ({ value, label }));
}
