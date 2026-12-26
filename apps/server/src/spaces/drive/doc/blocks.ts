import * as C from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";

import type {
  DriveBaseEntry,
  DriveElement,
  DrivePageElement,
  DrivePendingImage,
  DriveRun,
} from "../types.ts";
import {
  alignRows,
  columnsOf,
  driveLink,
  normalizeRuns,
  sanitizeDriveText,
  unchangedSpans,
} from "./runs.ts";

const isKnown = Schema.is(C.SpaceKnownBlock);
const isTable = Schema.is(C.SpaceTableBlock);

const LIST_TYPES: ReadonlyArray<string> = ["bulleted_item", "numbered_item", "todo_item"];
const SYNCED_MARKS: ReadonlyArray<string> = ["bold", "italic", "strike", "link"];

function driveRuns(runs: C.SpaceRichText): ReadonlyArray<DriveRun> {
  return normalizeRuns(
    runs.map((run) => {
      const has = (type: string) => run.marks.some((mark) => mark.type === type);
      const link = driveLink(run.marks.find((mark) => mark.type === "link")?.href);
      return {
        text: sanitizeDriveText(run.text),
        ...(has("bold") ? { bold: true as const } : {}),
        ...(has("italic") ? { italic: true as const } : {}),
        ...(has("strike") ? { strike: true as const } : {}),
        ...(link === undefined ? {} : { link }),
      };
    }),
  );
}

function blockElement(
  block: C.SpaceBlock,
  depth: number,
  base: DriveBaseEntry | undefined,
  pendingObjectId: string | undefined,
): DriveElement | null {
  if (block.type === "table") {
    return isTable(block)
      ? {
          kind: "table",
          headerRow: block.content.headerRow,
          rows: block.content.rows.map((row) => row.map(driveRuns)),
        }
      : null;
  }
  if (!isKnown(block)) return null;
  switch (block.type) {
    case "paragraph":
      return { kind: "paragraph", runs: driveRuns(block.content.runs) };
    case "heading":
      return {
        kind: "heading",
        level: block.content.level,
        runs: driveRuns(block.content.runs),
      };
    case "bulleted_item":
    case "numbered_item":
      return { kind: block.type, depth, runs: driveRuns(block.content.runs) };
    case "todo_item":
      return {
        kind: block.type,
        depth,
        checked: block.content.checked,
        runs: driveRuns(block.content.runs),
      };
    // Only an image that came from the Doc is in it.
    case "image":
      if (base?.element.kind === "image") return base.element;
      return pendingObjectId === undefined ? null : { kind: "image", objectId: pendingObjectId };
    default:
      return null;
  }
}

export interface DrivePageProjection {
  readonly elements: ReadonlyArray<DrivePageElement>;
  /** Blocks that stay on the page and are not synced with the Google Doc, in page order. */
  readonly localOnlyBlockIds: ReadonlyArray<C.SpaceBlockId>;
}

/**
 * Projects a page's live blocks in reading order. Only list items carry their children into the
 * Doc. `docDividers` is how many dividers the Doc has now: one beyond those in the base may be a
 * divider a crashed cycle already put on the page, so unbased ones are offered to the merge.
 * `pendingImages` names the Doc object of each image block such a cycle added.
 */
export function pageElements(
  blocks: ReadonlyArray<C.SpaceBlock>,
  base: ReadonlyArray<DriveBaseEntry>,
  docDividers = 0,
  pendingImages: ReadonlyArray<DrivePendingImage> = [],
): DrivePageProjection {
  const based = new Map(base.map((entry) => [entry.blockId, entry]));
  const pending = new Map(pendingImages.map((image) => [image.blockId, image.objectId]));
  const children = new Map<C.SpaceBlockId | null, Array<C.SpaceBlock>>();
  for (const block of blocks) {
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }
  for (const siblings of children.values())
    siblings.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  let spareDividers = docDividers - base.filter((e) => e.element.kind === "divider").length;
  const elements: Array<DrivePageElement> = [];
  const localOnlyBlockIds: Array<C.SpaceBlockId> = [];
  const visit = (parent: C.SpaceBlockId | null, depth: number, local: boolean) => {
    for (const block of children.get(parent) ?? []) {
      const list = LIST_TYPES.includes(block.type);
      let element: DriveElement | null = null;
      // Under a list item, only list items have a place in the Doc.
      if (!local && (depth === 0 || list)) {
        element = blockElement(block, depth, based.get(block.id), pending.get(block.id));
        if (block.type === "divider" && isKnown(block)) {
          if (based.has(block.id)) element = { kind: "divider" };
          else if (spareDividers > 0) {
            spareDividers--;
            element = { kind: "divider" };
          }
        }
      }
      if (element) {
        elements.push({ blockId: block.id, element });
        // Offered to the merge all the same, which keeps it matched to its Doc element.
        if (based.get(block.id)?.opaque) localOnlyBlockIds.push(block.id);
      } else {
        localOnlyBlockIds.push(block.id);
        // Only its nesting keeps this one out. Retyped or moved into a page-only block, it goes.
        const entry = based.get(block.id);
        if (
          entry &&
          !local &&
          !list &&
          depth > 0 &&
          (block.type === "divider" || blockElement(block, 0, entry, pending.get(block.id)))
        )
          elements.push({ blockId: block.id, element: entry.element, held: true });
      }
      visit(block.id, depth + 1, local || !list || !element);
    }
  };
  visit(null, 0, false);
  return { elements, localOnlyBlockIds };
}

/** Rebuilds rich text, keeping the marks the Doc cannot express on text that did not change. */
function richText(runs: ReadonlyArray<DriveRun>, previous: C.SpaceRichText = []): C.SpaceRichText {
  const spans = unchangedSpans(
    previous.map((run) => run.text).join(""),
    runs.map((run) => run.text).join(""),
  );
  const kept: Array<{ start: number; end: number; marks: C.SpaceRichRun["marks"] }> = [];
  let at = 0;
  for (const run of previous) {
    const start = at;
    at += run.text.length;
    const extra = run.marks.filter((mark) => !SYNCED_MARKS.includes(mark.type));
    // A link the Doc cannot hold was never sent, so its absence is not a removal.
    const local = run.marks.filter((m) => m.type === "link" && driveLink(m.href) === undefined);
    const marks = [...extra, ...local];
    if (marks.length === 0) continue;
    for (const span of spans) {
      const from = Math.max(start, span.from);
      const to = Math.min(at, span.from + span.length);
      const shift = span.to - span.from;
      if (from < to) kept.push({ start: from + shift, end: to + shift, marks });
    }
  }
  const out: Array<C.SpaceRichRun> = [];
  let offset = 0;
  for (const run of runs) {
    const end = offset + run.text.length;
    const cuts = [offset, end, ...kept.flatMap((k) => [k.start, k.end])]
      .filter((cut) => cut >= offset && cut <= end)
      .sort((a, b) => a - b);
    for (let i = 1; i < cuts.length; i++) {
      const from = cuts[i - 1]!;
      const to = cuts[i]!;
      if (from === to) continue;
      const extra = (kept.find((k) => k.start <= from && k.end >= to)?.marks ?? []).filter(
        (mark) => mark.type !== "link" || run.link === undefined,
      );
      out.push({
        text: run.text.slice(from - offset, to - offset),
        marks: [
          ...(run.bold ? [{ type: "bold", version: 1 }] : []),
          ...(run.italic ? [{ type: "italic", version: 1 }] : []),
          ...(run.strike ? [{ type: "strike", version: 1 }] : []),
          ...(run.link === undefined ? [] : [{ type: "link", version: 1, href: run.link }]),
          ...extra,
        ],
      });
    }
    offset = end;
  }
  return out;
}

type Rows = ReadonlyArray<ReadonlyArray<ReadonlyArray<DriveRun>>>;

/** Which old row each new one was. */
const aligned = (before: Rows, after: Rows) =>
  new Map(
    alignRows(before, after).flatMap(([old, next]) =>
      old === null || next === null ? [] : [[next, old] as const],
    ),
  );

/**
 * The type and content of the block for an element that came from the Doc. `previous` is the block
 * being updated; what the Doc cannot express is kept from it. An image needs its page asset.
 */
export function elementBlockContent(
  element: DriveElement,
  previous?: C.SpaceBlock,
  assetId?: C.SpaceAssetId,
): { readonly type: string; readonly content: Schema.Json } | null {
  const known = previous && isKnown(previous) ? previous : undefined;
  const oldRuns =
    known && "runs" in known.content ? (known.content.runs as C.SpaceRichText) : undefined;
  switch (element.kind) {
    case "paragraph":
    case "bulleted_item":
    case "numbered_item":
      return { type: element.kind, content: { runs: richText(element.runs, oldRuns) } };
    case "heading":
      return {
        type: element.kind,
        content: { level: element.level, runs: richText(element.runs, oldRuns) },
      };
    case "todo_item":
      return {
        type: element.kind,
        content: {
          checked: known?.type === "todo_item" ? known.content.checked : element.checked,
          runs: richText(element.runs, oldRuns),
        },
      };
    case "table": {
      const table = previous && isTable(previous) ? previous.content : undefined;
      // Cells are compared with the ones that moved to their place, so inserting shifts nothing.
      const old = table?.rows.map((row) => row.map(driveRuns)) ?? [];
      const rowOf = aligned(old, element.rows);
      const columnOf = aligned(columnsOf(old), columnsOf(element.rows));
      return {
        type: "table",
        content: {
          headerRow: table?.headerRow ?? element.headerRow,
          rows: element.rows.map((row, r) =>
            row.map((cell, c) => richText(cell, table?.rows[rowOf.get(r)!]?.[columnOf.get(c)!])),
          ),
        },
      };
    }
    case "divider":
      return { type: "divider", content: {} };
    case "image": {
      const asset =
        assetId ?? (known && "assetId" in known.content ? known.content.assetId : undefined);
      if (asset === undefined) return null;
      const caption = known && "caption" in known.content ? known.content.caption : undefined;
      return {
        type: "image",
        content: { assetId: asset, ...(caption === undefined ? {} : { caption }) },
      };
    }
  }
}
