import type { SpaceBlockId } from "@t2code/contracts/spaces";

import type { DriveBaseEntry, DriveDocElement, DriveElement, DrivePageElement } from "../types.ts";
import { heaviestChain, type ChainPair } from "./Chain.ts";
import {
  driveElementFamily,
  driveElementSimilarity,
  driveElementText,
  driveEntryHolds,
  hashDriveElement,
} from "./Element.ts";

const SIMILAR = 0.5;
/** Below this, two texts have nothing to do with each other. */
const RELATED = 0.25;
/** Outside its gap, only a near copy is taken for the same paragraph moved and edited. */
const MOVED_SIMILAR = 0.8;
/** Caps the pairs that hundreds of identical lines would make. */
const MAX_COPIES = 64;
/** Above this many pairs, a block is only compared with those near its own position. */
const MAX_SIMILARITY_CELLS = 10_000;
const NEARBY = 32;

export interface Hashed<A> {
  readonly value: A;
  readonly hash: string;
}

export interface DriveMatch {
  /** Base index to Doc index. */
  readonly baseToDoc: ReadonlyMap<number, number>;
  /** Page block not in the base to the Doc element with the same content. */
  readonly newToDoc: ReadonlyMap<SpaceBlockId, number>;
}

interface Rank {
  /** This is the `rank`th of `count` equal texts on its side. */
  readonly rank: number;
  readonly count: number;
}

/** Where the `rank`th copy of a text can have gone, allowing for the copies added or dropped. */
function near(copies: ReadonlyArray<number>, { rank, count }: Rank) {
  if (copies.length <= MAX_COPIES) return copies;
  const from = rank - MAX_COPIES / 2 - Math.max(0, count - copies.length);
  const to = rank + MAX_COPIES / 2 + Math.max(0, copies.length - count);
  return copies.slice(Math.max(0, from), to);
}

function ranks(hashes: ReadonlyArray<string>): ReadonlyArray<Rank> {
  const counts = new Map<string, number>();
  const found = hashes.map((hash) => {
    const rank = counts.get(hash) ?? 0;
    counts.set(hash, rank + 1);
    return rank;
  });
  return hashes.map((hash, index) => ({ rank: found[index]!, count: counts.get(hash)! }));
}

function indexByHash(doc: ReadonlyArray<Hashed<DriveDocElement>>) {
  const byHash = new Map<string, Array<number>>();
  doc.forEach(({ hash }, index) => {
    const list = byHash.get(hash);
    if (list) list.push(index);
    else byHash.set(hash, [index]);
  });
  return byHash;
}

/** The pairs a longest chain cannot do without. Where two orders are as good, neither is one. */
function certain(pairs: ReadonlyArray<ChainPair>, width: number) {
  const mirrored = pairs.map(({ i, j, weight }) => ({ i: -i, j: width - 1 - j, weight }));
  const other = new Set(heaviestChain(mirrored, width).map(({ i }) => -i));
  return heaviestChain(pairs, width).filter(({ i }) => other.has(i));
}

/**
 * Tells whether a page block and a Doc element sit between the same unmoved lines: those that
 * kept their base order on the page and in the Doc, and whose text the Doc holds once.
 */
function unmoved(
  base: ReadonlyArray<DriveBaseEntry>,
  page: ReadonlyArray<Hashed<DrivePageElement>>,
  pageRanks: ReadonlyArray<Rank>,
  byHash: ReadonlyMap<string, ReadonlyArray<number>>,
  docLength: number,
) {
  const baseAt = new Map(base.map((entry, index) => [entry.blockId, index]));
  const inOrder = certain(
    page.flatMap((item, i) => {
      const j = baseAt.get(item.value.blockId);
      return j === undefined ? [] : [{ i, j, weight: 1 }];
    }),
    base.length,
  );
  // A line with several copies only shows that another may have moved past it.
  const lines = certain(
    inOrder.flatMap(({ i }) =>
      near(byHash.get(page[i]!.hash) ?? [], pageRanks[i]!).map((j) => ({ i, j, weight: 1 })),
    ),
    docLength,
  ).filter(({ i }) => byHash.get(page[i]!.hash)!.length === 1);
  return (i: number, j: number) => {
    let low = 0;
    let high = lines.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lines[middle]!.i < i) low = middle + 1;
      else high = middle;
    }
    return (lines[low - 1]?.j ?? -1) < j && j < (lines[low]?.j ?? Infinity);
  };
}

/**
 * Says which Doc element each base entry and new page block is. Doc elements have no stable id, so
 * they match by unchanged content in order, then moved content, then edited content in place.
 */
export function matchDoc(
  base: ReadonlyArray<DriveBaseEntry>,
  page: ReadonlyArray<Hashed<DrivePageElement>>,
  doc: ReadonlyArray<Hashed<DriveDocElement>>,
): DriveMatch {
  const byHash = indexByHash(doc);
  const inBase = new Set(base.map((entry) => entry.blockId));
  const pageById = new Map(page.map((item) => [item.value.blockId, item]));
  /** A new blank line equals every other, so its content says nothing about which one it is. */
  const newBlank = page.map(
    ({ value }) =>
      !inBase.has(value.blockId) &&
      driveElementFamily(value.element) === "text" &&
      driveElementText(value.element) === "",
  );

  // Breaks a tie between blank lines: the one a table needs is the last to be a block's, and
  // among those, one followed by what follows the block.
  const spare = (j: number, after: DriveElement["kind"] | undefined) =>
    !doc[j]!.value.filler ? 0.5 : doc[j + 1]?.value.element.kind === after ? 0.25 : 0;
  // Where page and Doc already agree, which is what a crash between the writes leaves behind.
  const agreed = new Map<number, SpaceBlockId>();
  const agreedPairs: Array<ChainPair> = [];
  const pageRanks = ranks(page.map((item) => item.hash));
  const anchored = unmoved(base, page, pageRanks, byHash, doc.length);
  page.forEach((item, i) => {
    if (newBlank[i]) return;
    const known = inBase.has(item.value.blockId);
    const weight = known ? 1000 : 1001;
    for (const j of near(byHash.get(item.hash) ?? [], pageRanks[i]!))
      // What the page cannot hold is never a new page block, and a new one is never taken for
      // an element on the far side of a line nobody moved: that line would be retyped to suit it.
      if (known || (!doc[j]!.value.opaque && anchored(i, j)))
        agreedPairs.push({ i, j, weight: weight + spare(j, page[i + 1]?.value.element.kind) });
  });
  for (const { i, j } of heaviestChain(agreedPairs, doc.length))
    agreed.set(j, page[i]!.value.blockId);

  const copies = new Map<string, number>();
  for (const { hash } of page) copies.set(hash, (copies.get(hash) ?? 0) + 1);
  const baseRanks = ranks(base.map((entry) => entry.hash));
  const candidates = base.map((entry, index) => {
    const current = pageById.get(entry.blockId);
    // Once the Doc holds every copy of the edited text, the edit landed there and any copy of the
    // old text is another paragraph.
    const landed =
      current &&
      !driveEntryHolds(entry, current.hash) &&
      (byHash.get(current.hash)?.length ?? 0) >= copies.get(current.hash)!;
    const recorded = landed ? current.hash : entry.hash;
    const hashes = new Set([recorded, current?.hash ?? entry.hash]);
    if (!landed && entry.deeper !== undefined && "depth" in entry.element)
      hashes.add(hashDriveElement({ ...entry.element, depth: entry.deeper }));
    // Ties go to the untouched duplicate, which also keeps an open conflict from moving later.
    const presence = !current ? 1 : driveEntryHolds(entry, current.hash) ? 3 : 2;
    const found = [...hashes].flatMap((hash) =>
      near(byHash.get(hash) ?? [], baseRanks[index]!).map((j) => {
        const owner = agreed.get(j);
        const weight =
          1_000_000 +
          (owner === entry.blockId ? 1000 : 0) +
          (driveEntryHolds(entry, hash) ? 10 : 0) +
          presence +
          spare(j, base[index + 1]?.element.kind);
        return { j, weight, presence, ofNew: owner !== undefined && !inBase.has(owner) };
      }),
    );
    // A copy that a new page block accounts for is left to it, unless this block has no other.
    // A blank line the Doc deleted does not come back as the one a table needs.
    const own = found.filter(
      (candidate) => !candidate.ofNew && !(entry.gone && doc[candidate.j]!.value.filler),
    );
    return current && own.length === 0 && !entry.gone ? found : own;
  });

  const baseToDoc = new Map<number, number>();
  const used = new Set<number>();
  const take = (i: number, j: number) => {
    baseToDoc.set(i, j);
    used.add(j);
  };

  const anchors = heaviestChain(
    candidates.flatMap((list, i) => list.map(({ j, weight }) => ({ i, j, weight }))),
    doc.length,
  );
  for (const { i, j } of anchors) take(i, j);

  // Moved: same content, out of order.
  candidates
    .map((list, i) => ({ i, list }))
    .filter(({ i, list }) => list.length > 0 && !baseToDoc.has(i))
    .sort((a, b) => b.list[0]!.presence - a.list[0]!.presence || a.i - b.i)
    .forEach(({ i, list }) => {
      const free = list.find(({ j }) => !used.has(j));
      if (free) take(i, free.j);
    });

  // New on both sides with the same content.
  const newToDoc = new Map<SpaceBlockId, number>();
  for (const [j, blockId] of agreed) {
    if (inBase.has(blockId) || used.has(j)) continue;
    newToDoc.set(blockId, j);
    used.add(j);
  }

  // Edited: pair what is left between the same two anchors.
  const changed = (i: number) => {
    const current = pageById.get(base[i]!.blockId);
    return !current || !driveEntryHolds(base[i]!, current.hash);
  };
  const compatible = (i: number, j: number) =>
    driveElementFamily(base[i]!.element) === driveElementFamily(doc[j]!.value.element);
  const open = (i: number) => !baseToDoc.has(i) && !base[i]!.gone;
  // A filler line is matched by its content only, so no edit is ever paired with it.
  const unpaired = (j: number) => !used.has(j) && !doc[j]!.value.filler;
  const score = (i: number, j: number) =>
    driveElementSimilarity(base[i]!.element, doc[j]!.value.element);
  const between = (from: number, to: number, isFree: (index: number) => boolean) => {
    const found: Array<number> = [];
    for (let index = from + 1; index < to; index++) if (isFree(index)) found.push(index);
    return found;
  };
  const pairByPosition = (olds: ReadonlyArray<number>, news: ReadonlyArray<number>) => {
    const only = olds.length === 1 && news.length === 1;
    let next = 0;
    for (const i of olds) {
      // An edited block takes an unlike element only when there is no other candidate. Text beside
      // a table is no candidate for it: unpaired, the table would be on the page twice.
      const sole =
        only ||
        (base[i]!.element.kind === "table" &&
          olds.filter((other) => base[other]!.element.kind === "table").length === 1 &&
          news.filter((j) => compatible(i, j)).length === 1);
      if (changed(i) && !sole) continue;
      // A block that finds nothing to take leaves the rest for those after it.
      let at = next;
      while (at < news.length && !compatible(i, news[at]!)) at++;
      // Deleted on the page: an unrelated new line in its place would only clash with that.
      const gone = !pageById.has(base[i]!.blockId);
      if (at === news.length || (gone && score(i, news[at]!) < RELATED)) continue;
      take(i, news[at]!);
      next = at + 1;
    }
  };

  /** The pairs worth scoring, as positions in the two lists; bounded so merging stays quick. */
  const comparable = function* (olds: number, news: number) {
    const all = olds * news <= MAX_SIMILARITY_CELLS;
    const reach = NEARBY + Math.min(Math.abs(news - olds), NEARBY);
    for (let a = 0; a < olds; a++) {
      const centre = Math.round((a * news) / olds);
      const to = all ? news : Math.min(news, centre + reach + 1);
      for (let b = all ? 0 : Math.max(0, centre - reach); b < to; b++) yield [a, b] as const;
    }
  };

  const edges = [{ i: -1, j: -1 }, ...anchors, { i: base.length, j: doc.length }];
  const gaps: Array<readonly [ReadonlyArray<number>, ReadonlyArray<number>]> = [];
  for (let edge = 1; edge < edges.length; edge++) {
    const from = edges[edge - 1]!;
    const to = edges[edge]!;
    const olds = between(from.i, to.i, open);
    const news = between(from.j, to.j, unpaired);
    if (olds.length === 0 || news.length === 0) continue;
    const similar: Array<ChainPair> = [];
    for (const [a, b] of comparable(olds.length, news.length)) {
      const weight = score(olds[a]!, news[b]!);
      if (weight >= SIMILAR) similar.push({ i: a, j: b, weight });
    }
    let previous = { i: -1, j: -1 };
    for (const next of [
      ...heaviestChain(similar, news.length),
      { i: olds.length, j: news.length },
    ]) {
      gaps.push([olds.slice(previous.i + 1, next.i), news.slice(previous.j + 1, next.j)]);
      if (next.i < olds.length) take(olds[next.i]!, news[next.j]!);
      previous = next;
    }
  }

  // Moved and edited at once, which would otherwise read as deleted and added again.
  const left = base.flatMap((_, i) => (open(i) ? [i] : []));
  const free = doc.flatMap((_, j) => (unpaired(j) ? [j] : []));
  const moves: Array<ChainPair> = [];
  for (const [a, b] of comparable(left.length, free.length)) {
    const i = left[a]!;
    const j = free[b]!;
    const weight = compatible(i, j) ? score(i, j) : 0;
    if (weight >= MOVED_SIMILAR) moves.push({ i, j, weight });
  }
  for (const { i, j } of moves.sort((a, b) => b.weight - a.weight || a.i - b.i || a.j - b.j))
    if (open(i) && !used.has(j)) take(i, j);

  for (const [olds, news] of gaps) pairByPosition(olds.filter(open), news.filter(unpaired));

  // A new blank line takes a Doc line only between its neighbours. Any other would read as a
  // reorder, and what lies between, a table too, would be deleted and inserted again.
  const baseAt = new Map(base.map((entry, index) => [entry.blockId, index]));
  const placed = page.map(({ value }, i) => {
    if (newBlank[i]) return undefined;
    const at = baseAt.get(value.blockId);
    return at === undefined ? newToDoc.get(value.blockId) : baseToDoc.get(at);
  });
  const following: Array<number> = [];
  for (let i = page.length - 1, next = doc.length; i >= 0; i--) {
    following[i] = next;
    next = placed[i] ?? next;
  }
  let previous = -1;
  page.forEach((item, i) => {
    if (!newBlank[i]) {
      previous = placed[i] ?? previous;
      return;
    }
    const j = byHash.get(item.hash)?.find((j) => j > previous && j < following[i]! && !used.has(j));
    if (j === undefined) return;
    newToDoc.set(item.value.blockId, j);
    used.add(j);
    previous = j;
  });
  return { baseToDoc, newToDoc };
}
