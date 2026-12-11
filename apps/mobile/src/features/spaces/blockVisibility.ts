import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";
import {
  isSpaceTabPaneBlock,
  isSpaceTabsBlock,
  spaceTocHeadings,
} from "@t2code/client-runtime/spaces";
import { SpaceBlockId, type SpaceBlock } from "@t2code/contracts/spaces";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface VisibleTabPane {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
}

export interface VisibleSpaceBlock {
  readonly block: SpaceBlock;
  readonly depth: number;
  readonly tabs?: { readonly panes: readonly VisibleTabPane[]; readonly active: string };
  /** The first row of every column after the first: the reader draws a hairline above it. */
  readonly columnStart?: true;
}

const MAX_DEPTH = 16;

const isColumnShell = (block: SpaceBlock) =>
  block.type === "column_list" || block.type === "column";

/** Kinds mobile only shows; the block and everything under it is never edited on mobile. */
const READ_ONLY_CONTAINER_TYPES: readonly string[] = [
  "tabs",
  "tab_pane",
  "synced_block",
  "synced_ref",
  "column_list",
  "column",
  "table",
  "table_of_contents",
  "bookmark",
];

/** Kinds that draw their own read-only card, so the row adds no "edit on desktop" note. */
const SELF_EXPLAINING_TYPES: readonly string[] = [
  "tabs",
  "synced_block",
  "table",
  "table_of_contents",
  "bookmark",
];

export const isMobileSelfExplainingBlock = (block: SpaceBlock): boolean =>
  SELF_EXPLAINING_TYPES.includes(block.type);

/** True when the block, or any loaded ancestor, is a tabs, synced, column, table, contents or bookmark kind. */
export function isMobileReadOnlyBlock(blocks: readonly SpaceBlock[], block: SpaceBlock): boolean {
  const byId = new Map(blocks.map((item) => [item.id, item]));
  const seen = new Set<string>();
  for (
    let current: SpaceBlock | undefined = block;
    current && !seen.has(current.id);
    current = current.parentId === null ? undefined : byId.get(current.parentId)
  ) {
    if (READ_ONLY_CONTAINER_TYPES.includes(current.type)) return true;
    seen.add(current.id);
  }
  return false;
}

/**
 * The rows the reader shows: pane, column list and column rows and inactive panes' content are
 * hidden, each tabs row carries its loaded panes, and depth ignores tabs, pane and column ancestors so
 * their content lines up with its container.
 */
export function visibleSpaceBlocks(
  blocks: readonly SpaceBlock[],
  activePaneByTabs: ReadonlyMap<string, string>,
): readonly VisibleSpaceBlock[] {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const panesOf = new Map<string, VisibleTabPane[]>();
  for (const block of blocks) {
    if (block.parentId === null || !isSpaceTabPaneBlock(block)) continue;
    const panes = panesOf.get(block.parentId) ?? [];
    panes.push({
      id: block.id,
      title: block.content.title,
      ...(block.content.icon ? { icon: block.content.icon } : {}),
    });
    panesOf.set(block.parentId, panes);
  }
  const activeOf = (tabsId: string) => {
    const panes = panesOf.get(tabsId) ?? [];
    const chosen = activePaneByTabs.get(tabsId);
    return panes.find((pane) => pane.id === chosen)?.id ?? panes[0]?.id ?? "";
  };
  const columnsOf = new Map<string, string[]>();
  for (const block of blocks)
    if (block.parentId !== null && block.type === "column")
      columnsOf.set(block.parentId, [...(columnsOf.get(block.parentId) ?? []), block.id]);
  const startedColumns = new Set<string>();
  const rows: VisibleSpaceBlock[] = [];
  for (const block of blocks) {
    if (isSpaceTabPaneBlock(block) || isColumnShell(block)) continue;
    let hidden = false;
    let depth = 0;
    const seen = new Set([block.id]);
    let child: SpaceBlock = block;
    for (let steps = 0; child.parentId !== null && steps < MAX_DEPTH; steps++) {
      const parent = byId.get(child.parentId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      if (isSpaceTabPaneBlock(parent) && parent.parentId !== null)
        hidden ||= activeOf(parent.parentId) !== parent.id;
      else if (!isSpaceTabsBlock(parent) && !isColumnShell(parent)) depth++;
      child = parent;
    }
    if (hidden) continue;
    const column = block.parentId === null ? undefined : byId.get(block.parentId);
    let columnStart = false;
    if (column?.type === "column" && !startedColumns.has(column.id)) {
      startedColumns.add(column.id);
      columnStart = column.parentId !== null && columnsOf.get(column.parentId)?.[0] !== column.id;
    }
    rows.push({
      block,
      depth,
      ...(columnStart ? { columnStart: true as const } : {}),
      ...(isSpaceTabsBlock(block)
        ? { tabs: { panes: panesOf.get(block.id) ?? [], active: activeOf(block.id) } }
        : {}),
    });
  }
  return rows;
}

/** What a synced copy says when its original cannot be shown; null when there is content. */
export function syncedRefNotice(status: "found" | "deleted" | "unavailable"): string | null {
  return status === "deleted"
    ? m(msg("The original synced block was deleted."))
    : status === "unavailable"
      ? m(msg("The original is unavailable (it may be in Trash)."))
      : null;
}

const decodeBlockId = Schema.decodeUnknownOption(SpaceBlockId);

/** The original a `synced_ref` copy points at, or null when the block is not a well-formed copy. */
export function syncedRefSource(block: SpaceBlock): SpaceBlockId | null {
  if (block.type !== "synced_ref" || typeof block.content !== "object" || block.content === null)
    return null;
  const source = "sourceBlockId" in block.content ? block.content.sourceBlockId : undefined;
  const decoded = decodeBlockId(source);
  return Option.isSome(decoded) ? decoded.value : null;
}

export type TocTarget = ReturnType<typeof spaceTocHeadings>[number] & { readonly index: number };

/** The loaded headings that have a row to jump to, with that row's index. */
export function tocTargets(
  rows: readonly VisibleSpaceBlock[],
  blocks: readonly SpaceBlock[],
): readonly TocTarget[] {
  const indexOf = new Map(rows.map((row, index) => [row.block.id, index]));
  return spaceTocHeadings(blocks).flatMap((heading) => {
    const index = indexOf.get(heading.id);
    return index === undefined ? [] : [{ ...heading, index }];
  });
}
