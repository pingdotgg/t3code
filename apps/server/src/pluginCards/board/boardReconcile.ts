import {
  IsoDateTime,
  NonNegativeInt,
  PLUGIN_BOARD_DONE_DAYS,
  PluginBoardColumn,
  PluginBoardLane,
  PluginInitiativeOutcome,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const LaneSlugs = Schema.Array(TrimmedNonEmptyString);

/** Every slug in `cards` sits in exactly one lane, and each lane lists only slugs in `cards`. */
export const BoardFileV2 = Schema.Struct({
  version: Schema.Literal(2),
  revision: NonNegativeInt,
  /** False until the first reconcile marks the initiatives already open as offered. */
  seeded: Schema.Boolean,
  lanes: Schema.Struct({
    parked: LaneSlugs,
    later: LaneSlugs,
    next: LaneSlugs,
    now: LaneSlugs,
    done: LaneSlugs,
  }),
  cards: Schema.Record(
    TrimmedNonEmptyString,
    Schema.Struct({
      movedAt: IsoDateTime,
      movedItselfFrom: Schema.NullOr(PluginBoardLane),
      returnTo: Schema.NullOr(PluginBoardColumn),
      closedAt: Schema.NullOr(IsoDateTime),
      outcome: Schema.NullOr(PluginInitiativeOutcome),
      /** Null until a reconcile has observed it, and a null never moves the card. */
      pairOpen: Schema.NullOr(Schema.Boolean),
    }),
  ),
  /** Initiatives the board has seen; an offered one is never added to Next by itself again. */
  known: Schema.Record(
    TrimmedNonEmptyString,
    Schema.Struct({ firstSeenAt: IsoDateTime, offered: Schema.Boolean }),
  ),
  /** Closes and reopens the Board started, whose moves therefore carry no "moved itself" mark. */
  expect: Schema.Record(
    TrimmedNonEmptyString,
    Schema.Struct({ kind: Schema.Literals(["close", "reopen"]), at: IsoDateTime }),
  ),
});
export type BoardFileV2 = typeof BoardFileV2.Type;
export type BoardFileCard = BoardFileV2["cards"][string];
type Lanes = { -readonly [Lane in PluginBoardLane]: Array<string> };

export interface BoardObservation {
  readonly now: string;
  readonly open: ReadonlyArray<{
    readonly slug: string;
    readonly startedFromChat: boolean;
    /** "unlisted": the runs read named no pair. "unread": there was no trustworthy runs read. */
    readonly pairOpen: boolean | "unlisted" | "unread";
  }>;
  readonly closed: ReadonlyArray<{
    readonly slug: string;
    readonly outcome: PluginInitiativeOutcome;
    readonly closedAt: string;
  }>;
}

const EXPECTATION_TTL_MS = 15 * 60 * 1000;
// A chat's thread can be mapped to its initiative well after the slug first appears.
const CHAT_START_WINDOW_MS = 24 * 60 * 60 * 1000;
const DONE_TTL_MS = PLUGIN_BOARD_DONE_DAYS * 24 * 60 * 60 * 1000;
const PAIR_START_LANES = ["parked", "later", "next"] as const;

export const emptyBoardFile: BoardFileV2 = {
  version: 2,
  revision: 0,
  seeded: false,
  lanes: { parked: [], later: [], next: [], now: [], done: [] },
  cards: {},
  known: {},
  expect: {},
};

export const laneOf = (lanes: BoardFileV2["lanes"], slug: string): PluginBoardLane | null =>
  (Object.keys(lanes) as Array<PluginBoardLane>).find((lane) => lanes[lane].includes(slug)) ?? null;

const copyLanes = (lanes: BoardFileV2["lanes"]): Lanes => ({
  parked: [...lanes.parked],
  later: [...lanes.later],
  next: [...lanes.next],
  now: [...lanes.now],
  done: [...lanes.done],
});

// Replaces each lane rather than splicing it, so a loop over a lane can move cards out of it.
const takeOut = (lanes: Lanes, slug: string) => {
  for (const lane of Object.keys(lanes) as Array<PluginBoardLane>) {
    lanes[lane] = lanes[lane].filter((entry) => entry !== slug);
  }
};

const putOnTop = (lanes: Lanes, lane: PluginBoardLane, slug: string) => {
  takeOut(lanes, slug);
  lanes[lane].unshift(slug);
};

/** A slug such as "constructor" would otherwise read an inherited property. */
export const bySlug = <A>(record: { readonly [slug: string]: A }, slug: string): A | undefined =>
  Object.hasOwn(record, slug) ? record[slug] : undefined;

// A pair left out of one read is no evidence that it stopped.
const nextPairOpen = (
  stored: boolean | null,
  seen: BoardObservation["open"][number]["pairOpen"],
): boolean | null => (seen === "unread" ? stored : seen === "unlisted" ? (stored ?? false) : seen);

const ageMs = (at: string, nowMs: number) => nowMs - Date.parse(at);

/** Applies what the live read proves; a slug absent from both lists keeps its card as it is. */
export function reconcileBoard(file: BoardFileV2, observed: BoardObservation): BoardFileV2 | null {
  const { now } = observed;
  const nowMs = Date.parse(now);
  const lanes = copyLanes(file.lanes);
  const cards: Record<string, BoardFileCard> = { ...file.cards };
  const known: Record<string, BoardFileV2["known"][string]> = { ...file.known };
  const expect: Record<string, BoardFileV2["expect"][string]> = { ...file.expect };
  const open = new Map(observed.open.map((entry) => [entry.slug, entry]));
  const closed = new Map(observed.closed.map((entry) => [entry.slug, entry]));
  const markOffered = (slug: string) => {
    known[slug] = { firstSeenAt: bySlug(known, slug)?.firstSeenAt ?? now, offered: true };
  };
  const syncPairOpen = () => {
    for (const [slug, card] of Object.entries(cards)) {
      const seen = open.get(slug);
      if (seen === undefined) continue;
      const pairOpen = nextPairOpen(card.pairOpen, seen.pairOpen);
      if (card.pairOpen !== pairOpen) cards[slug] = { ...card, pairOpen };
    }
  };
  const result = (seeded: boolean): BoardFileV2 | null => {
    const next: BoardFileV2 = { ...file, seeded, lanes, cards, known, expect };
    return JSON.stringify(next) === JSON.stringify(file) ? null : next;
  };

  // The first pass after an upgrade or a fresh file adopts what is already open, so the
  // board does not fill with every initiative or mark cards that only look moved.
  if (!file.seeded) {
    for (const slug of open.keys()) markOffered(slug);
    for (const slug of Object.keys(cards)) {
      if (closed.has(slug) && !open.has(slug)) {
        takeOut(lanes, slug);
        delete cards[slug];
      }
    }
    syncPairOpen();
    return result(true);
  }

  for (const [slug, expectation] of Object.entries(expect)) {
    if (ageMs(expectation.at, nowMs) > EXPECTATION_TTL_MS) delete expect[slug];
  }

  const consumeExpectation = (slug: string, kind: "close" | "reopen") => {
    if (expect[slug]?.kind !== kind) return false;
    delete expect[slug];
    return true;
  };

  for (const entry of observed.open) {
    const seen = bySlug(known, entry.slug) ?? { firstSeenAt: now, offered: false };
    known[entry.slug] = seen;
    if (seen.offered || !entry.startedFromChat) continue;
    if (!(ageMs(seen.firstSeenAt, nowMs) < CHAT_START_WINDOW_MS)) continue;
    markOffered(entry.slug);
    if (bySlug(cards, entry.slug) !== undefined) continue;
    putOnTop(lanes, "next", entry.slug);
    cards[entry.slug] = {
      movedAt: now,
      movedItselfFrom: null,
      returnTo: null,
      closedAt: null,
      outcome: null,
      pairOpen: nextPairOpen(null, entry.pairOpen),
    };
  }

  for (const [slug, closure] of closed) {
    const card = bySlug(cards, slug);
    const lane = laneOf(lanes, slug);
    if (card === undefined || lane === null || lane === "done") continue;
    putOnTop(lanes, "done", slug);
    cards[slug] = {
      ...card,
      movedAt: now,
      movedItselfFrom: consumeExpectation(slug, "close") ? null : lane,
      returnTo: lane,
      closedAt: closure.closedAt,
      outcome: closure.outcome,
    };
  }

  for (const slug of lanes.done) {
    const card = cards[slug];
    if (card === undefined || !open.has(slug)) continue;
    putOnTop(lanes, card.returnTo ?? "next", slug);
    cards[slug] = {
      ...card,
      movedAt: now,
      movedItselfFrom: consumeExpectation(slug, "reopen") ? null : "done",
      returnTo: null,
      closedAt: null,
      outcome: null,
    };
  }

  for (const lane of PAIR_START_LANES) {
    for (const slug of lanes[lane]) {
      const card = cards[slug];
      if (card?.pairOpen !== false || open.get(slug)?.pairOpen !== true) continue;
      putOnTop(lanes, "now", slug);
      cards[slug] = { ...card, movedAt: now, movedItselfFrom: lane };
    }
  }
  syncPairOpen();

  for (const slug of lanes.done) {
    const closedAt = cards[slug]?.closedAt ?? null;
    if (closedAt === null || !(ageMs(closedAt, nowMs) > DONE_TTL_MS)) continue;
    takeOut(lanes, slug);
    delete cards[slug];
    markOffered(slug);
  }

  return result(true);
}
