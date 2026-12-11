import type { SpaceBlock, SpaceBlockId, SpaceBookmarkBlock } from "@t2code/contracts/spaces";

import { isKnownSpaceBlock, isSafeSpaceLink, isSpaceTableBlock } from "./values.ts";

interface TocHeading {
  readonly id: SpaceBlockId;
  readonly level: 1 | 2 | 3;
  readonly text: string;
}

const compareOrder = (left: SpaceBlock, right: SpaceBlock) =>
  left.order < right.order ? -1 : left.order > right.order ? 1 : 0;

/** Blocks depth first in reading order; a block whose parent is not in the list reads as a root. */
function inDocumentOrder(blocks: readonly SpaceBlock[]): SpaceBlock[] {
  const ids = new Set(blocks.map((block) => block.id));
  const children = new Map<SpaceBlockId | null, SpaceBlock[]>();
  for (const block of blocks) {
    const parent = block.parentId !== null && ids.has(block.parentId) ? block.parentId : null;
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [block]);
    else siblings.push(block);
  }
  const ordered: SpaceBlock[] = [];
  const visit = (parent: SpaceBlockId | null) => {
    for (const block of (children.get(parent) ?? []).sort(compareOrder)) {
      ordered.push(block);
      visit(block.id);
    }
  };
  visit(null);
  return ordered;
}

/** The headings of the loaded blocks in document order; headings without text are left out. */
export function spaceTocHeadings(blocks: readonly SpaceBlock[]): readonly TocHeading[] {
  const headings: TocHeading[] = [];
  for (const block of inDocumentOrder(blocks)) {
    if (!isKnownSpaceBlock(block) || block.type !== "heading") continue;
    const text = block.content.runs
      .map((run) => run.text)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (text !== "") headings.push({ id: block.id, level: block.content.level, text });
  }
  return headings;
}

/** What a bookmark card shows; `href` is null when the link must not be opened. */
export function spaceBookmarkDisplay(block: SpaceBookmarkBlock): {
  readonly href: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly host: string;
} {
  const { url, title, description } = block.content;
  let host = "";
  try {
    host = new URL(url).host.replace(/^www\./, "");
  } catch {
    host = "";
  }
  return {
    href: isSafeSpaceLink(url) ? url : null,
    title: title ?? (host === "" ? url : host),
    description: description ?? null,
    host,
  };
}

/** A table's cells as plain text, row by row; null for any other block. */
export function spaceTableCells(block: SpaceBlock): readonly (readonly string[])[] | null {
  if (!isSpaceTableBlock(block)) return null;
  return block.content.rows.map((row) => row.map((cell) => cell.map((run) => run.text).join("")));
}
