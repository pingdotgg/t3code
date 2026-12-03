import type { PreviewMiniPlayerFrame } from "../preview/previewMiniPlayerLayout";
import { DETAILS_CARD_CLEARANCE } from "./chatCanvasLayout";

export const THREAD_DETAILS_CARD_GAP = 12;
const THREAD_DETAILS_BOTTOM_GAP = 18;

export function resolveThreadDetailsCardDensity(
  height: number,
  content: { full: number; compact: number },
) {
  if (content.full === 0 || content.full <= height) return "full";
  if (content.compact === 0 || content.compact <= height) return "compact";
  return "essential";
}

/** Sections a squeezed inline card drops whole, the first to go first. */
export const THREAD_DETAILS_CUT_ORDER = [
  "cards",
  "usage",
  "scripts",
  "repositories",
  "pullRequests",
] as const;
export type ThreadDetailsCutUnit = (typeof THREAD_DETAILS_CUT_ORDER)[number];

/** Rows a shortened list keeps before the card drops whole sections. */
const THREAD_DETAILS_LIST_MIN_ROWS = 2;

/** A list of rows the squeezed card can draw shorter, measured as the full card draws it. */
export interface ThreadDetailsList {
  readonly id: string;
  readonly unit: ThreadDetailsCutUnit | null;
  /** The list's height in the full card, its own "Show more" row included. */
  readonly full: number;
  /** Where each row ends, from the top of the list. */
  readonly rowBottoms: ReadonlyArray<number>;
}

/** Rows a shortened list shows, and the height that clips it after the last of them. */
export type ThreadDetailsListBudgets = Readonly<Record<string, { rows: number; clip: number }>>;

const NO_BUDGETS: ThreadDetailsListBudgets = {};

/**
 * Shortens lists a row at a time, longest first, in an order `height` does not change, then
 * drops sections in THREAD_DETAILS_CUT_ORDER. All heights are full ones, so the answer never
 * feeds back. Sections from `keep` on stay: the user opened a list there and its toggle is inside.
 */
export function resolveThreadDetailsCut(
  height: number,
  content: {
    readonly full: number;
    readonly slots: Partial<Record<ThreadDetailsCutUnit, number>>;
    readonly reveal: number;
    readonly keep?: number;
    readonly lists?: ReadonlyArray<ThreadDetailsList>;
    /** The height of the "Show N more" row a shortened list ends with. */
    readonly more?: number;
  },
): { readonly cut: number; readonly budgets: ThreadDetailsListBudgets } {
  if (content.full <= height) return { cut: 0, budgets: NO_BUDGETS };
  const more = content.more ?? 0;
  const lists = (content.lists ?? []).map((list) => ({
    list,
    rows: list.rowBottoms.length,
    height: list.full,
    rank: list.unit === null ? THREAD_DETAILS_CUT_ORDER.length : unitIndex(list.unit),
  }));
  // A list's next step is its longest shorter form that is still shorter than it is now; the
  // first step also pays for the "Show N more" row.
  const nextRows = (entry: (typeof lists)[number]) => {
    const min = Math.min(THREAD_DETAILS_LIST_MIN_ROWS, entry.list.rowBottoms.length);
    for (let rows = entry.rows - 1; rows >= min; rows--) {
      if (entry.list.rowBottoms[rows - 1]! + more < entry.height) return rows;
    }
    return null;
  };
  let total = content.full;
  const budgets: Record<string, { rows: number; clip: number }> = {};
  while (total > height) {
    let next: { entry: (typeof lists)[number]; rows: number } | null = null;
    for (const entry of lists) {
      const rows = nextRows(entry);
      if (rows === null) continue;
      if (
        next === null ||
        entry.rows > next.entry.rows ||
        (entry.rows === next.entry.rows && entry.rank < next.entry.rank)
      )
        next = { entry, rows };
    }
    if (next === null) break;
    const clip = next.entry.list.rowBottoms[next.rows - 1]!;
    total -= next.entry.height - (clip + more);
    next.entry.rows = next.rows;
    next.entry.height = clip + more;
    budgets[next.entry.list.id] = { rows: next.rows, clip };
  }
  const shortened = Object.keys(budgets).length > 0 ? budgets : NO_BUDGETS;
  if (total <= height) return { cut: 0, budgets: shortened };
  // Cut sections lose their lists; the lists left keep their shortest form.
  total += content.reveal;
  for (const [index, unit] of THREAD_DETAILS_CUT_ORDER.entries()) {
    if (total <= height || index === content.keep) return { cut: index, budgets: shortened };
    const saved = lists
      .filter((entry) => entry.list.unit === unit)
      .reduce((sum, entry) => sum + entry.list.full - entry.height, 0);
    total -= (content.slots[unit] ?? 0) - saved;
  }
  return { cut: THREAD_DETAILS_CUT_ORDER.length, budgets: shortened };
}

const unitIndex = (unit: ThreadDetailsCutUnit) => THREAD_DETAILS_CUT_ORDER.indexOf(unit);

export function resolveThreadDetailsCardLayout({
  container,
  narrowestWidth = container.width,
  width,
  lane,
  frame,
  overlapsDetailsCard = false,
  topInset = 0,
}: {
  container: { width: number; height: number };
  // While a panel animates the container, the card fits only if it fits at both ends.
  narrowestWidth?: number;
  /** The measured --thread-details-panel-width, which scales with the interface font size. */
  width: number;
  lane: { padding: number; minChatWidth: number };
  frame: PreviewMiniPlayerFrame | null;
  overlapsDetailsCard?: boolean;
  topInset?: number;
}) {
  const gap = THREAD_DETAILS_CARD_GAP;
  const x = container.width - width - gap;
  // The transition ends are sampled once, so a resize mid-animation can leave them
  // wider than the container is now.
  const fitWidth = Math.min(narrowestWidth, container.width);
  if (fitWidth - width - gap - DETAILS_CARD_CLEARANCE - lane.padding < lane.minChatWidth)
    return null;
  const y = gap + topInset;
  const height =
    overlapsDetailsCard && frame && frame.x + frame.width > x - gap && frame.x < x + width + gap
      ? Math.min(container.height - y - THREAD_DETAILS_BOTTOM_GAP, frame.y - y - gap)
      : container.height - y - THREAD_DETAILS_BOTTOM_GAP;
  if (height < 160) return null;
  return {
    x,
    right: gap,
    width,
    y,
    height,
  } as const;
}
