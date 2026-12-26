import { SpaceDriveConflictId, type SpaceBlockId } from "@t2code/contracts/spaces";
// oxlint-disable effecttsgo/node-builtin-import -- the merge is pure and synchronous, so it hashes with the platform SHA-256.
import * as NodeCrypto from "node:crypto";

import type {
  DriveBaseEntry,
  DriveConflict,
  DriveDocElement,
  DriveDocOp,
  DriveElement,
  DriveMergeInput,
  DriveMergeResult,
  DrivePageOp,
} from "../types.ts";
import { heaviestChain } from "./Chain.ts";
import {
  driveElementFamily,
  driveElementText,
  driveEntryHolds,
  hashDriveElement,
} from "./Element.ts";
import { matchDoc } from "./Match.ts";

interface Item {
  readonly blockId: SpaceBlockId;
  readonly entry: DriveBaseEntry | undefined;
  readonly pageAt: number | undefined;
  readonly docAt: number | undefined;
}

function conflictId(blockId: SpaceBlockId, spaces: string | null, google: string | null) {
  return SpaceDriveConflictId.make(
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([blockId, spaces, google]))
      .digest("hex"),
  );
}

/** Takes the Doc's content, keeping what the Doc cannot express from the page. */
function fromDoc(doc: DriveElement, page: DriveElement): DriveElement {
  if (doc.kind === "todo_item" && page.kind === "todo_item")
    return { ...doc, checked: page.checked };
  if (doc.kind === "table" && page.kind === "table") return { ...doc, headerRow: page.headerRow };
  return doc;
}

/** Emptying a line removes its writing as much as deleting it does. */
const blanked = (before: DriveElement, after: DriveElement) =>
  driveElementFamily(before) === "text" &&
  driveElementText(before) !== "" &&
  driveElementText(after) === "";

const depthOf = (element: DriveElement) => ("depth" in element ? element.depth : 0);

const atDepth = (element: DriveElement, depth: number) =>
  "depth" in element && element.depth !== depth ? { ...element, depth } : element;

/** What an element holds. How deep it nests is merged apart, like its position. */
const contentHash = (element: DriveElement) =>
  hashDriveElement("depth" in element ? { ...element, depth: 0 } : element);

/** `element` at the depth of the side that moved it; where both did, Spaces wins. */
function nested(element: DriveElement, base: DriveElement, page: DriveElement, doc: DriveElement) {
  if (!("depth" in element)) return element;
  const depth = depthOf(page) === depthOf(base) ? depthOf(doc) : depthOf(page);
  return depth === element.depth ? element : { ...element, depth };
}

const pinned = (doc: DriveDocElement) =>
  doc.locked || doc.element.kind === "divider" || doc.element.kind === "image";

/**
 * Keeps its place in the Doc, and other blocks move around it. A rebuilt table would lose its
 * cell styles, widths, links and comments.
 */
const rooted = (doc: DriveDocElement) => pinned(doc) || doc.element.kind === "table";

/** The Docs API can insert neither. */
const writable = (element: DriveElement) => element.kind !== "divider" && element.kind !== "image";

/** An update cannot turn one into the other, so the element is deleted and inserted again. */
const needsRewrite = (doc: DriveElement, next: DriveElement) =>
  driveElementFamily(doc) !== driveElementFamily(next);

/** Items of `from` outside the heaviest run that is already in the order of `to`. */
function outOfOrder<A>(
  from: ReadonlyArray<A>,
  to: ReadonlyArray<A>,
  weight: (value: A) => number,
): Set<A> {
  const position = new Map(to.map((value, index) => [value, index]));
  const pairs = from.flatMap((value, i) => {
    const j = position.get(value);
    return j === undefined ? [] : [{ i, j, weight: weight(value) }];
  });
  const kept = new Set(heaviestChain(pairs, to.length).map((pair) => from[pair.i]!));
  return new Set(pairs.map((pair) => from[pair.i]!).filter((value) => !kept.has(value)));
}

/** Puts `item` after the nearest item before it in `side` that `list` has and `moving` lacks. */
function place<A>(
  list: Array<A>,
  side: ReadonlyArray<A>,
  item: A,
  moving: ReadonlySet<A> = new Set(),
  skip: (value: A) => boolean = () => false,
) {
  let at = 0;
  for (let index = side.indexOf(item) - 1; index >= 0; index--) {
    if (moving.has(side[index]!)) continue;
    const found = list.indexOf(side[index]!);
    if (found < 0) continue;
    at = found + 1;
    break;
  }
  while (at < list.length && skip(list[at]!)) at++;
  list.splice(at, 0, item);
}

/**
 * The order both sides should have. A reorder made on one side follows to the other; where both
 * moved the same block, Spaces wins. Elements the Doc cannot move keep the Doc's order.
 */
function targetOrder(
  base: ReadonlyArray<Item>,
  pageOrder: ReadonlyArray<Item>,
  docOrder: ReadonlyArray<Item>,
  isPinned: (item: Item) => boolean,
  isTable: (item: Item) => boolean,
) {
  const weight = (item: Item) => (isPinned(item) ? 1.5 : 1);
  // A drag across a table is read as the other blocks moving, however many they are.
  const movedByPage = outOfOrder(pageOrder, base, (item) =>
    isTable(item) ? pageOrder.length * 2 : weight(item),
  );
  const movedByDoc = outOfOrder(docOrder, base, weight);
  if (pageOrder.every((item, index) => docOrder[index] === item))
    return { target: [...pageOrder], movedByPage, movedByDoc };
  const relocate = new Set(
    pageOrder.filter((item) => (movedByPage.has(item) ? isPinned(item) : movedByDoc.has(item))),
  );
  const target = pageOrder.filter((item) => !relocate.has(item));
  for (const item of docOrder) if (relocate.has(item)) place(target, docOrder, item);
  const fixed = docOrder.filter(isPinned);
  let next = 0;
  target.forEach((item, index) => {
    if (isPinned(item)) target[index] = fixed[next++]!;
  });
  return { target, movedByPage, movedByDoc };
}

/**
 * Three-way merge of a page and its Google Doc against the content at the last sync. Pure and
 * deterministic. A `delete` and an `insert` of one `blockId` in `pageOps` is a move.
 */
export function mergeDrive(input: DriveMergeInput): DriveMergeResult {
  const page = input.page.map((value) => ({ value, hash: hashDriveElement(value.element) }));
  const doc = input.doc.map((value) => ({ value, hash: hashDriveElement(value.element) }));
  const match = matchDoc(input.base, page, doc);
  const pageIndex = new Map(page.map((item, index) => [item.value.blockId, index]));

  const items: Array<Item> = input.base.flatMap((entry, index) => {
    const pageAt = pageIndex.get(entry.blockId);
    const docAt = match.baseToDoc.get(index);
    // Once the Doc changes or drops a held line it is the Doc's own: what is there now comes to
    // the page as a new block, and the held one stays page-only.
    if (pageAt !== undefined && page[pageAt]!.value.held) {
      const line = docAt === undefined ? undefined : doc[docAt]!.value;
      if (!line || (!line.opaque && contentHash(line.element) !== contentHash(entry.element)))
        return [];
    }
    return [{ blockId: entry.blockId, entry, pageAt, docAt }];
  });
  const inBase = new Set(input.base.map((entry) => entry.blockId));
  page.forEach((item, pageAt) => {
    const { blockId } = item.value;
    if (inBase.has(blockId)) return;
    items.push({ blockId, entry: undefined, pageAt, docAt: match.newToDoc.get(blockId) });
  });
  const claimed = new Set(items.map((item) => item.docAt));
  const unclaimed = doc.flatMap((_, docAt) => (claimed.has(docAt) ? [] : [docAt]));
  const docNew = unclaimed.filter(
    (docAt) => !doc[docAt]!.value.filler && !doc[docAt]!.value.opaque,
  );
  /** Unclaimed filler lines by where they end. */
  const spare = new Map(
    unclaimed.flatMap((docAt) => {
      const { value } = doc[docAt]!;
      return value.filler ? [[value.endIndex, value] as const] : [];
    }),
  );

  const conflicts: Array<DriveConflict> = [];
  /** Kept on both sides with this content. */
  const merged = new Map<Item, DriveElement>();
  /** Left exactly as it is, with its old base entry. */
  const frozen = new Set<Item>();
  const docRemoved = new Set<Item>();
  /** Turned into a divider or image in Spaces: the text leaves the Doc, the block stays local. */
  const localized = new Set<Item>();
  let pageDeletes = 0;
  let docDeletes = 0;

  for (const item of items) {
    const { entry } = item;
    const p = item.pageAt === undefined ? undefined : page[item.pageAt]!;
    const d = item.docAt === undefined ? undefined : doc[item.docAt]!;
    const conflict = () => {
      frozen.add(item);
      conflicts.push({
        conflictId: conflictId(item.blockId, p?.hash ?? null, d?.hash ?? null),
        blockId: item.blockId,
        spaces: p?.value.element ?? null,
        google: d?.value.element ?? null,
        // With the block gone from the page, only a locked element refuses the deletion.
        canKeepSpaces: !d || (p ? !pinned(d.value) : !d.value.locked),
      });
    };
    if (entry && (d?.value.opaque || p?.value.held)) frozen.add(item);
    else if (p && d) {
      if (p.hash === d.hash) merged.set(item, p.value.element);
      else {
        const before = entry!.element;
        const was = contentHash(before);
        const inPage = contentHash(p.value.element);
        const inDoc = contentHash(d.value.element);
        const at = (element: DriveElement) =>
          nested(element, before, p.value.element, d.value.element);
        // Nesting alone is never a conflict, but a locked element is never written.
        const settle = (element: DriveElement) => {
          if (pinned(d.value) && hashDriveElement(element) !== d.hash) conflict();
          else merged.set(item, element);
        };
        if (inPage === inDoc) settle(at(p.value.element));
        else if (inPage === was) {
          if (blanked(before, d.value.element)) pageDeletes++;
          settle(at(fromDoc(d.value.element, p.value.element)));
        } else if (inDoc !== was || pinned(d.value)) conflict();
        else if (writable(p.value.element)) {
          if (blanked(before, p.value.element)) docDeletes++;
          merged.set(item, at(p.value.element));
        } else {
          docDeletes++;
          docRemoved.add(item);
          localized.add(item);
        }
      }
    } else if (p) {
      // A page-only block; a new divider or image stays local and never enters the base.
      if (!entry) continue;
      // Typing on an image's line stops it reading as an image; it is still in the Doc.
      if (entry.element.kind === "image" && input.heldImages?.has(entry.element.objectId))
        frozen.add(item);
      else if (driveEntryHolds(entry, p.hash)) pageDeletes++;
      else conflict();
    } else if (d) {
      if (!driveEntryHolds(entry!, d.hash)) conflict();
      // Images only travel from the Doc to the page.
      else if (d.value.element.kind === "image") frozen.add(item);
      else if (d.value.locked) conflict();
      else {
        docDeletes++;
        docRemoved.add(item);
      }
    }
  }

  const total = input.base.length;
  const deleted = Math.max(pageDeletes, docDeletes);
  if (!input.allowMassDeletion && deleted * 2 > total) {
    return {
      pageOps: [],
      docOps: [],
      conflicts,
      guard: { side: pageDeletes >= docDeletes ? "spaces" : "google", deleted, total },
      nextBase: input.base,
      docBase: input.base,
    };
  }

  const added = docNew.map((docAt) => {
    const item: Item = {
      blockId: input.newBlockId(),
      entry: undefined,
      pageAt: undefined,
      docAt,
    };
    merged.set(item, doc[docAt]!.value.element);
    return item;
  });
  const byPage = items
    .filter((item) => item.pageAt !== undefined)
    .sort((a, b) => a.pageAt! - b.pageAt!);
  const byDoc = [...items, ...added]
    .filter((item) => item.docAt !== undefined)
    .sort((a, b) => a.docAt! - b.docAt!);

  const shared = (item: Item) =>
    item.pageAt !== undefined &&
    item.docAt !== undefined &&
    !frozen.has(item) &&
    !localized.has(item);
  const isPinned = (item: Item) => rooted(doc[item.docAt!]!.value);
  const sharedDoc = byDoc.filter(shared);
  const { target, movedByPage, movedByDoc } = targetOrder(
    items.filter((item) => item.entry && shared(item)),
    byPage.filter(shared),
    sharedDoc,
    isPinned,
    (item) => doc[item.docAt!]!.value.element.kind === "table",
  );
  const docMoves = outOfOrder(sharedDoc, target, (item) =>
    isPinned(item) ? sharedDoc.length * 2 : movedByPage.has(item) ? 1 : 1.5,
  );
  const pageMoves = outOfOrder(byPage.filter(shared), target, (item) =>
    movedByDoc.has(item) ? 1 : 1.5,
  );

  // One merged sequence, so what both sides add at one spot lands in the same order.
  const sequence = [...target];
  // What moves into a spot in the Doc is inserted before whatever already follows that spot.
  const arriving = (item: Item) => docMoves.has(item);
  for (const item of byDoc) if (frozen.has(item)) place(sequence, byDoc, item, docMoves, arriving);
  // A frozen block stays put on each side, so where the sides differ it cannot anchor a write.
  const astray = (side: ReadonlyArray<Item>, moving: ReadonlySet<Item>) =>
    outOfOrder(
      side.filter((item) => !moving.has(item)),
      sequence,
      (item) => (frozen.has(item) ? 1 : 2),
    );
  const astrayOnPage = astray(byPage, pageMoves);
  const offPage = new Set([...pageMoves, ...astrayOnPage]);
  const placed = new Set(sequence);
  for (const item of byPage) if (!placed.has(item)) place(sequence, byPage, item, offPage);
  const newToDoc = new Set(byPage.filter((item) => item.docAt === undefined));
  const astrayInDoc = astray(byDoc, docMoves);
  const offDoc = new Set([...docMoves, ...astrayInDoc]);
  for (const item of added)
    place(sequence, byDoc, item, offDoc, (next) => newToDoc.has(next) || arriving(next));

  // A list item nests only under what is before it, which a frozen or held line can make differ
  // between the sides. Each side is measured against its own lines and the base records what both
  // can hold, so the side that can nest deeper keeps it and the other is not written.
  const fitted = new Map<Item, { readonly page: number; readonly doc: number }>();
  let openOnPage = 0;
  let openInDoc = 0;
  for (const item of sequence) {
    const p = item.pageAt === undefined ? undefined : page[item.pageAt]!.value;
    const d = item.docAt === undefined ? undefined : doc[item.docAt]!.value;
    const own = !item.entry && !d && p && writable(p.element) ? p.element : undefined;
    const next = merged.get(item) ?? own;
    // A held line does not end a list on the page: it is nested under it.
    const onPage = !frozen.has(item)
      ? next
      : p && !p.held && !astrayOnPage.has(item)
        ? p.element
        : undefined;
    const inDoc = !frozen.has(item) ? next : d && !astrayInDoc.has(item) ? d.element : undefined;
    const depths = {
      page: onPage ? Math.min(depthOf(onPage), openOnPage) : 0,
      doc: inDoc ? Math.min(depthOf(inDoc), openInDoc) : 0,
    };
    if (onPage) openOnPage = "depth" in onPage ? depths.page + 1 : 0;
    if (inDoc) openInDoc = "depth" in inDoc ? depths.doc + 1 : 0;
    if (next) fitted.set(item, depths);
  }

  const addedSet = new Set(added);
  const pageDeleteOps: Array<DrivePageOp> = [];
  const pageUpdateOps: Array<DrivePageOp> = [];
  const pageInsertOps: Array<DrivePageOp> = [];
  const docOps: Array<{ readonly at: number; readonly order: number; readonly op: DriveDocOp }> =
    [];
  const nextBase: Array<DriveBaseEntry> = [];
  let afterBlockId: SpaceBlockId | null = null;
  let docEnd = input.doc[0]?.startIndex ?? 1;
  /** Items the page has yet to take. */
  const pulled = new Set<Item>();
  // A conflicted block the Doc no longer holds must not pair with whatever is typed there next.
  const kept = (item: Item): DriveBaseEntry => {
    const { gone: _, opaque: __, ...entry } = item.entry!;
    if (item.docAt === undefined) return { ...entry, gone: true };
    return doc[item.docAt]!.value.opaque ? { ...entry, opaque: true } : entry;
  };

  sequence.forEach((item, order) => {
    const p = item.pageAt === undefined ? undefined : page[item.pageAt]!;
    const d = item.docAt === undefined ? undefined : doc[item.docAt]!;
    const element = merged.get(item);
    const remember = (value: DriveElement, deepest = 0) => {
      const { entry } = item;
      const sameAsset =
        entry?.assetId !== undefined &&
        value.kind === "image" &&
        entry.element.kind === "image" &&
        entry.element.objectId === value.objectId;
      nextBase.push({
        blockId: item.blockId,
        element: value,
        hash: hashDriveElement(value),
        ...(deepest > depthOf(value) ? { deeper: deepest } : {}),
        ...(sameAsset ? { assetId: entry.assetId } : {}),
      });
    };
    // Ahead of a filler line, not between it and the table that needs it.
    const insertInDoc = (value: DriveElement, before: number, moved?: DriveDocElement) => {
      const at = spare.get(before)?.startIndex ?? before;
      const op = { kind: "insert", index: at, element: value } as const;
      docOps.push({ at, order, op: moved ? { ...op, moved } : op });
    };
    const deleteFromDoc = (target: DriveDocElement) =>
      docOps.push({ at: target.startIndex, order: -1, op: { kind: "delete", target } });

    if (frozen.has(item)) {
      nextBase.push(kept(item));
      if (p && !astrayOnPage.has(item)) afterBlockId = item.blockId;
      if (d && !astrayInDoc.has(item)) docEnd = d.value.endIndex;
    } else if (element) {
      const fit = fitted.get(item)!;
      const onPage = atDepth(element, fit.page);
      // Only a change of depth is written: one the Doc merely reads differently is left.
      const inDoc =
        d && depthOf(d.value.element) === depthOf(element) ? element : atDepth(element, fit.doc);
      const hash = hashDriveElement(inDoc);
      remember(
        atDepth(element, Math.min(fit.page, fit.doc)),
        Math.max(depthOf(onPage), depthOf(inDoc)),
      );

      if (addedSet.has(item) || pageMoves.has(item)) {
        if (p) pageDeleteOps.push({ kind: "delete", blockId: item.blockId });
        pageInsertOps.push({
          kind: "insert",
          blockId: item.blockId,
          afterBlockId,
          element: onPage,
        });
        pulled.add(item);
      } else if (p && p.hash !== hashDriveElement(onPage)) {
        pageUpdateOps.push({ kind: "update", blockId: item.blockId, element: onPage });
        pulled.add(item);
      }
      afterBlockId = item.blockId;

      // Merged content always has its Doc element.
      if (docMoves.has(item)) {
        deleteFromDoc(d!.value);
        insertInDoc(inDoc, docEnd, d!.value);
      } else {
        const target = d!.value;
        if (d!.hash !== hash) {
          if (needsRewrite(target.element, inDoc)) {
            deleteFromDoc(target);
            insertInDoc(inDoc, target.startIndex);
          } else {
            docOps.push({
              at: target.startIndex,
              order: -1,
              op: { kind: "update", target, element: inDoc },
            });
          }
        }
        docEnd = target.endIndex;
      }
    } else if (localized.has(item)) {
      afterBlockId = item.blockId;
    } else if (!item.entry) {
      // A divider or image added in Spaces.
      if (p && writable(p.value.element)) {
        const value = p.value.element;
        const fit = fitted.get(item)!;
        const onPage = atDepth(value, fit.page);
        if (onPage !== value)
          pageUpdateOps.push({ kind: "update", blockId: item.blockId, element: onPage });
        remember(atDepth(value, Math.min(fit.page, fit.doc)), Math.max(fit.page, fit.doc));
        insertInDoc(atDepth(value, fit.doc), docEnd);
      }
      afterBlockId = item.blockId;
    } else if (p) {
      pageDeleteOps.push({ kind: "delete", blockId: item.blockId });
      pulled.add(item);
    }
  });
  // The next merge pairs by position: an entry follows its Doc element, or else keeps its place.
  const baseItems = items.filter((item) => item.entry);
  const byBlock = new Map(nextBase.map((entry) => [entry.blockId, entry]));
  const baseOrder = sequence.filter(
    (item) => byBlock.has(item.blockId) && !(frozen.has(item) && item.docAt === undefined),
  );
  for (const item of baseItems) {
    if (!frozen.has(item)) continue;
    byBlock.set(item.blockId, kept(item));
    if (item.docAt === undefined) place(baseOrder, baseItems, item);
  }

  // Deleted on the page, so no longer part of the sequence.
  for (const item of docRemoved)
    docOps.push({
      at: doc[item.docAt!]!.value.startIndex,
      order: -1,
      op: { kind: "delete", target: doc[item.docAt!]!.value },
    });
  // A table takes the blank line before it along, or that line would stay behind as a block.
  for (const { op } of docOps) {
    if (op.kind !== "delete" || op.target.element.kind !== "table") continue;
    const filler = spare.get(op.target.startIndex);
    if (filler)
      docOps.push({ at: filler.startIndex, order: -1, op: { kind: "delete", target: filler } });
  }

  // What the Doc takes moves its base entry; what only the page has yet to take keeps the old one.
  const docBaseOrder = [...baseItems];
  for (const item of sequence) {
    const added = !item.entry && byBlock.has(item.blockId) && !pulled.has(item);
    if (!docMoves.has(item) && !added) continue;
    const at = docBaseOrder.indexOf(item);
    if (at >= 0) docBaseOrder.splice(at, 1);
    place(docBaseOrder, sequence, item);
  }
  const docBase = docBaseOrder.flatMap((item) => {
    const next = byBlock.get(item.blockId);
    // A block the page has yet to move already holds what the Doc now does.
    const caughtUp = item.pageAt !== undefined && page[item.pageAt]!.hash === next?.hash;
    const entry = pulled.has(item) && !caughtUp ? item.entry : next;
    return entry ? [entry] : [];
  });

  return {
    pageOps: [...pageDeleteOps, ...pageUpdateOps, ...pageInsertOps],
    // Highest index first; at one index the existing element goes first, then inserts in reverse.
    docOps: docOps
      .sort(
        (a, b) => b.at - a.at || Number(a.order >= 0) - Number(b.order >= 0) || b.order - a.order,
      )
      .map(({ op }) => op),
    conflicts,
    guard: null,
    nextBase: baseOrder.map((item) => byBlock.get(item.blockId)!),
    docBase,
  };
}

/**
 * The base entry that settles a conflict: the losing side's version, so the next merge writes the
 * winner over it. Null removes the entry.
 */
export function resolvedBaseEntry(
  conflict: DriveConflict,
  keep: "spaces" | "google",
): DriveBaseEntry | null {
  const losing = keep === "spaces" ? conflict.google : conflict.spaces;
  if (!losing) return null;
  return {
    blockId: conflict.blockId,
    element: losing,
    hash: hashDriveElement(losing),
    ...(conflict.google ? {} : { gone: true as const }),
  };
}
