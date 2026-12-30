/**
 * Where the live session's cards sit near the cursor, for a client that draws them. A card stays
 * where it appeared: it moves only out from under the pointer, once, or to the display the user
 * moved to. The Mac's helper has its own copy (native/desktop-control/TandemCards.swift), which also
 * keeps cards beside windows and controls. Top-left origins, in one unit throughout.
 */
export interface Spot {
  readonly x: number;
  readonly y: number;
}
export interface Size {
  readonly width: number;
  readonly height: number;
}
export interface Rect extends Spot, Size {}

export interface PlacedTandemCard {
  readonly id: string;
  /** What it measures now. */
  readonly size: Size;
  /** Where it is; null before it first appears. */
  readonly rect: Rect | null;
  /** It got out of the pointer's way once, so now it stays put for the user to close. */
  readonly movedAside: boolean;
}

const MARGIN = 8;
const GAP = 14;
const POINTER = 24;

const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

export const rectContains = (rect: Rect, spot: Spot) =>
  spot.x >= rect.x &&
  spot.x < rect.x + rect.width &&
  spot.y >= rect.y &&
  spot.y < rect.y + rect.height;

/** Moved as little as needed to be `margin` inside `room`; one that is too big keeps its top left in. */
export const insideRect = (rect: Rect, room: Rect, margin: number): Rect => ({
  ...rect,
  x: Math.max(room.x + margin, Math.min(rect.x, room.x + room.width - margin - rect.width)),
  y: Math.max(room.y + margin, Math.min(rect.y, room.y + room.height - margin - rect.height)),
});

/** Beside the cursor, above it and to its right when there is room, clear of it and of `avoiding`. */
export function besideCursor(
  size: Size,
  cursor: Spot,
  room: Rect,
  avoiding: ReadonlyArray<Rect>,
): Rect {
  const pointer = {
    x: cursor.x - POINTER / 2,
    y: cursor.y - POINTER / 2,
    width: POINTER,
    height: POINTER,
  };
  const right = cursor.x + GAP;
  const left = cursor.x - GAP - size.width;
  const above = cursor.y - GAP - size.height;
  const below = cursor.y + GAP;
  // Next to the cards already there, for when all four corners are taken.
  const stacked = avoiding.flatMap((card) => [
    { x: card.x, y: card.y - MARGIN - size.height },
    { x: card.x, y: card.y + card.height + MARGIN },
  ]);
  const places = [
    { x: right, y: above },
    { x: left, y: above },
    { x: right, y: below },
    { x: left, y: below },
    ...stacked,
  ].map((spot) => insideRect({ ...spot, ...size }, room, MARGIN));
  const cost = (rect: Rect) => {
    const x = Math.min(Math.max(cursor.x, rect.x), rect.x + rect.width);
    const y = Math.min(Math.max(cursor.y, rect.y), rect.y + rect.height);
    return {
      covered: [pointer, ...avoiding].reduce((sum, other) => sum + overlap(rect, other), 0),
      far: Math.hypot(x - cursor.x, y - cursor.y),
    };
  };
  return places
    .map((rect) => ({ rect, ...cost(rect) }))
    .reduce((best, next) =>
      next.covered < best.covered || (next.covered === best.covered && next.far < best.far - 0.5)
        ? next
        : best,
    ).rect;
}

/** Gives every card a place: the ones that are fine where they are keep it. */
export function placeTandemCards(
  cards: ReadonlyArray<PlacedTandemCard>,
  {
    cursor,
    room,
    avoiding,
  }: { readonly cursor: Spot; readonly room: Rect; readonly avoiding: ReadonlyArray<Rect> },
): ReadonlyArray<PlacedTandemCard> {
  const kept = cards.map((card) => {
    if (card.rect === null || overlap(card.rect, room) === 0) return { ...card, rect: null };
    const { width, height } = card.rect;
    if (width === card.size.width && height === card.size.height) return card;
    const grown = { x: card.rect.x, y: card.rect.y, ...card.size };
    const fits =
      grown.x + grown.width <= room.x + room.width &&
      grown.y + grown.height <= room.y + room.height &&
      !rectContains(grown, cursor);
    return { ...card, rect: fits ? grown : null };
  });
  const taken = [...avoiding, ...kept.flatMap(({ rect }) => (rect === null ? [] : [rect]))];
  return kept.map((card) => {
    if (card.rect !== null) return card;
    const rect = besideCursor(card.size, cursor, room, taken);
    taken.push(rect);
    return { ...card, rect };
  });
}

/** The card the pointer is on moves out of its way the first time; after that it can be closed. */
export function tandemCardUnderPointer(
  cards: ReadonlyArray<PlacedTandemCard>,
  cursor: Spot,
): { readonly id: string; readonly todo: "move" | "offer-close" } | null {
  const card = cards.find(({ rect }) => rect !== null && rectContains(rect, cursor));
  if (card === undefined) return null;
  return { id: card.id, todo: card.movedAside ? "offer-close" : "move" };
}

/** Takes a card's place away, so the next placing finds it another one. */
export const moveTandemCardAside = (
  cards: ReadonlyArray<PlacedTandemCard>,
  id: string,
): ReadonlyArray<PlacedTandemCard> =>
  cards.map((card) => (card.id === id ? { ...card, rect: null, movedAside: true } : card));
