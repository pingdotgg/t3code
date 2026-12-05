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

/** Workspace sections a squeezed inline card drops whole after its cards, the first to go first. */
const THREAD_DETAILS_CUT_ORDER = ["usage", "scripts", "repositories", "pullRequests"] as const;
export type ThreadDetailsCutUnit = (typeof THREAD_DETAILS_CUT_ORDER)[number];

/** Rows a long list keeps before any list goes down to one row. */
const THREAD_DETAILS_LIST_MIN_ROWS = 2;

/** A list of rows the squeezed card can draw shorter, measured as the full card draws it. */
export interface ThreadDetailsList {
  readonly id: string;
  /** The section the card drops with the list. */
  readonly unit: string | null;
  /** The card section that can fold to its header line around the list. */
  readonly section: string | null;
  /** It shows running or waiting things, so it keeps its rows longest. */
  readonly active: boolean;
  /** The list's height in the full card, its own "Show more" row included. */
  readonly full: number;
  /** Where each row ends, from the top of the list. */
  readonly rowBottoms: ReadonlyArray<number>;
}

/** A section the card can drop whole, in the order the card draws them. */
export interface ThreadDetailsUnit {
  readonly id: string;
  readonly slot: number;
  readonly active: boolean;
  /** Cards sharing a block; the block's stack gap goes with the last of them. */
  readonly group: string | null;
  readonly gap: number;
}

/** A card section that can fold to its header line, measured as the full card draws it. */
export interface ThreadDetailsFoldSection {
  readonly id: string;
  readonly unit: string | null;
  readonly active: boolean;
  readonly full: number;
  /** What folding to the header line takes off. */
  readonly body: number;
}

/** Rows a shortened list shows, and the height that clips it after the last of them. */
export type ThreadDetailsListBudgets = Readonly<Record<string, { rows: number; clip: number }>>;

export interface ThreadDetailsSqueeze {
  readonly cut: ReadonlySet<string>;
  readonly budgets: ThreadDetailsListBudgets;
  /** Cards whose header line opens their shortened lists, in place of the lists' Show N more rows. */
  readonly peeks: ReadonlySet<string>;
  /** Sections folded to their header line, and the height that clips each there. */
  readonly headers: Readonly<Record<string, number>>;
}

const NO_SQUEEZE: ThreadDetailsSqueeze = {
  cut: new Set(),
  budgets: {},
  peeks: new Set(),
  headers: {},
};

/**
 * Squeezes in steps whose order `height` never changes, so a shorter card never shows more:
 * lists to 2 rows, then each card's lists to 1 row, header line opening them, header line alone,
 * quiet cards before busy ones; then sections drop one at a time. Heights are full ones, so the
 * answer never feeds back. Sections in `keep` hold a list the user opened.
 */
export function resolveThreadDetailsCut(
  height: number,
  content: {
    readonly full: number;
    readonly units: ReadonlyArray<ThreadDetailsUnit>;
    readonly reveal: number;
    readonly keep?: ReadonlyArray<string>;
    readonly lists?: ReadonlyArray<ThreadDetailsList>;
    readonly sections?: ReadonlyArray<ThreadDetailsFoldSection>;
    /** The height of the "Show N more" row a shortened list ends with. */
    readonly more?: number;
  },
): ThreadDetailsSqueeze {
  if (content.full <= height) return NO_SQUEEZE;
  const more = content.more ?? 0;
  let total = content.full;
  const unitLeft = new Map(content.units.map((unit) => [unit.id, unit.slot]));
  const bodyLeft = new Map((content.sections ?? []).map((section) => [section.id, section.body]));
  const save = (unit: string | null, section: string | null, saved: number) => {
    total -= saved;
    if (unit !== null) unitLeft.set(unit, (unitLeft.get(unit) ?? 0) - saved);
    if (section !== null) bodyLeft.set(section, (bodyLeft.get(section) ?? 0) - saved);
  };
  const lists = (content.lists ?? []).map((list, index) => ({
    list,
    index,
    rows: list.rowBottoms.length,
    height: list.full,
  }));
  // A list's next step is its longest shorter form that is still shorter than it is now; the
  // first step also pays for the "Show N more" row.
  const nextRows = (entry: (typeof lists)[number], min: number) => {
    for (let rows = entry.rows - 1; rows >= Math.min(min, entry.rows); rows--) {
      if (entry.list.rowBottoms[rows - 1]! + more < entry.height) return rows;
    }
    return null;
  };
  const budgets: Record<string, { rows: number; clip: number }> = {};
  const shorten = (active: boolean, min: number) => {
    for (;;) {
      if (total <= height) return;
      let next: { entry: (typeof lists)[number]; rows: number } | null = null;
      for (const entry of lists) {
        if (entry.list.active !== active) continue;
        const rows = nextRows(entry, min);
        if (rows === null) continue;
        if (
          next === null ||
          entry.rows > next.entry.rows ||
          (entry.rows === next.entry.rows && entry.index > next.entry.index)
        )
          next = { entry, rows };
      }
      if (next === null) return;
      const { entry, rows } = next;
      const clip = entry.list.rowBottoms[rows - 1]!;
      save(entry.list.unit, entry.list.section, entry.height - (clip + more));
      entry.rows = rows;
      entry.height = clip + more;
      budgets[entry.list.id] = { rows, clip };
    }
  };
  // A card's header line takes over its lists' Show N more rows, then folds the card.
  const peeks = new Set<string>();
  const peek = (active: boolean) => {
    for (const section of (content.sections ?? []).toReversed()) {
      if (total <= height) return;
      if (section.active !== active) continue;
      const shortened = lists.filter(
        (entry) => entry.list.section === section.id && entry.rows < entry.list.rowBottoms.length,
      );
      if (shortened.length === 0) continue;
      for (const entry of shortened) {
        save(entry.list.unit, section.id, more);
        entry.height -= more;
      }
      peeks.add(section.id);
    }
  };
  const headers: Record<string, number> = {};
  const fold = (active: boolean) => {
    for (const section of (content.sections ?? []).toReversed()) {
      if (total <= height) return;
      const body = bodyLeft.get(section.id) ?? 0;
      if (section.active !== active || body <= 0) continue;
      save(section.unit, section.id, body);
      headers[section.id] = section.full - section.body;
    }
  };
  shorten(false, THREAD_DETAILS_LIST_MIN_ROWS);
  shorten(true, THREAD_DETAILS_LIST_MIN_ROWS);
  shorten(false, 1);
  peek(false);
  fold(false);
  shorten(true, 1);
  peek(true);
  fold(true);
  const squeezed = { budgets, peeks, headers };
  if (total <= height) return { cut: NO_SQUEEZE.cut, ...squeezed };
  total += content.reveal;
  const trayRank = (id: string) => THREAD_DETAILS_CUT_ORDER.findIndex((unit) => unit === id);
  const cards = content.units
    .filter((unit) => trayRank(unit.id) < 0)
    .toReversed()
    .toSorted((left, right) => Number(left.active) - Number(right.active));
  const tray = content.units
    .filter((unit) => trayRank(unit.id) >= 0)
    .toSorted((left, right) => trayRank(left.id) - trayRank(right.id));
  const cut = new Set<string>();
  for (const unit of [...cards, ...tray]) {
    if (total <= height) break;
    if (content.keep?.includes(unit.id)) continue;
    cut.add(unit.id);
    total -= unitLeft.get(unit.id) ?? 0;
    if (
      unit.group !== null &&
      content.units.every((other) => other.group !== unit.group || cut.has(other.id))
    )
      total -= unit.gap;
  }
  return { cut, ...squeezed };
}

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
