import type { WorkItemSummary } from "@t3tools/contracts";

/**
 * Ledger rows older than this many days are history: the board keeps them behind an explicit
 * "include history" toggle so long-lived environments do not drown their active work.
 */
export const BOT_LEDGER_STALE_DAYS = 30;
export const BOT_LEDGER_STALE_MS = BOT_LEDGER_STALE_DAYS * 24 * 60 * 60 * 1000;

/** Two delivery rails: Meituan ONES carries releases, everything else is a plain issue tracker. */
export type BotLedgerTrack = "meituan" | "github";

export interface BotLedgerDelivery {
  readonly item: WorkItemSummary;
  readonly track: BotLedgerTrack;
}

export interface BotLedgerPartition {
  /** Unfinished items tracked against an issue, with the rail that owns their delivery. */
  readonly activeDeliveries: readonly BotLedgerDelivery[];
  /** Zero-form Todos: local work that has not been tied to an issue yet. */
  readonly todos: readonly WorkItemSummary[];
  /** Delivery-complete, archived, or finished Todos. */
  readonly closedItems: readonly WorkItemSummary[];
  /** Rows the stale filter folded away; the toolbar shows it beside the history toggle. */
  readonly hiddenHistoryCount: number;
}

function updatedAtMs(item: WorkItemSummary): number | null {
  const parsed = Date.parse(item.updatedAt);
  return Number.isNaN(parsed) ? null : parsed;
}

function isDeliveryClosed(item: WorkItemSummary): boolean {
  const summary = item.deliverySummary;
  return (
    summary !== undefined &&
    summary.progress === "delivery_complete" &&
    summary.synced &&
    summary.error === null
  );
}

/**
 * A delivery closed itself once it synced every required pull request and release. An archived or
 * finished Todo likewise belongs in history, not in the active columns.
 */
function isClosed(item: WorkItemSummary): boolean {
  if (item.archived) return true;
  if (item.deliverySummary !== undefined) return isDeliveryClosed(item);
  return item.issue === undefined && item.status === "done";
}

export type BotLedgerDisplayStatus = WorkItemSummary["status"] | "archived";

export function botLedgerItemDisplayStatus(item: WorkItemSummary): BotLedgerDisplayStatus {
  if (item.status === "done" || isDeliveryClosed(item)) return "done";
  if (item.archived) return "archived";
  return item.status;
}

function isActiveDelivery(item: WorkItemSummary): boolean {
  return (
    !item.archived &&
    item.issue !== undefined &&
    item.deliverySummary !== undefined &&
    !isClosed(item)
  );
}

function isTodo(item: WorkItemSummary): boolean {
  return (
    !item.archived &&
    item.issue === undefined &&
    item.deliverySummary === undefined &&
    item.status !== "done"
  );
}

function byUpdatedDesc(left: WorkItemSummary, right: WorkItemSummary): number {
  const leftMs = updatedAtMs(left) ?? 0;
  const rightMs = updatedAtMs(right) ?? 0;
  return rightMs - leftMs;
}

/**
 * Splits a `workItemsLive` page into the three ledger groups and applies the 30-day history fold.
 * An unparsable timestamp is never treated as stale, so a malformed row stays visible instead of
 * vanishing silently.
 */
export function partitionBotLedgerItems(
  items: readonly WorkItemSummary[],
  options: { readonly nowMs: number; readonly includeHistory: boolean },
): BotLedgerPartition {
  const staleBefore = options.nowMs - BOT_LEDGER_STALE_MS;
  const visible = (item: WorkItemSummary) => {
    if (options.includeHistory) return true;
    const updatedAt = updatedAtMs(item);
    return updatedAt === null || updatedAt >= staleBefore;
  };

  const activeDeliveries: BotLedgerDelivery[] = [];
  const todos: WorkItemSummary[] = [];
  const closedItems: WorkItemSummary[] = [];
  let hiddenHistoryCount = 0;

  for (const item of items) {
    const closed = isClosed(item);
    const active = !closed && isActiveDelivery(item);
    const todo = !closed && !active && isTodo(item);
    // Anything else (an issue-linked item with no delivery yet) is neither a delivery nor a Todo.
    if (!closed && !active && !todo) continue;
    if (!visible(item)) {
      hiddenHistoryCount += 1;
      continue;
    }
    if (active) {
      activeDeliveries.push({ item, track: item.issue!.provider });
    } else if (todo) {
      todos.push(item);
    } else {
      closedItems.push(item);
    }
  }

  activeDeliveries.sort((left, right) => byUpdatedDesc(left.item, right.item));
  todos.sort(byUpdatedDesc);
  closedItems.sort(byUpdatedDesc);

  return { activeDeliveries, todos, closedItems, hiddenHistoryCount };
}
