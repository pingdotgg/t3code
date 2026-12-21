import {
  repositoryGroupingDisplayNameOf,
  repositoryGroupingKeyOf,
  type BotPeerWorkSnapshot,
  type BotSyncedCodingAgent,
  type EnvironmentId,
  type MessageId,
  type NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

import type { EditQueuedRunInput, StartThreadTurnInput } from "../operations/commands.ts";
import { resolveThreadCurrentPullRequestLink } from "../threadPullRequests.ts";
import { threadKey } from "./entities.ts";
import {
  delegatedChildIsWorking,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "./models.ts";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";
import { botReplyAssistantItemIdBySentItemId } from "./turnItemPresentation.ts";

// The bot folder's hooks own these files. T3 only reads them, so a format it does not know
// shows as unreadable (to-dos, questions) or as no link (runs) instead of failing.
export const BOT_TODO_FILE = "TODO.json";
export const BOT_QUESTIONS_FILE = "QUESTIONS.json";
export const botTodoRunsFile = (todoId: string) => `workspace/tracking/${todoId}.json`;

const BOT_TODO_KNOWN_STATUSES = [
  "open",
  "doing",
  "waiting",
  "review",
  "done",
  "cancelled",
] as const;
export type KnownBotTodoStatus = (typeof BOT_TODO_KNOWN_STATUSES)[number];
export type BotTodoStatus = KnownBotTodoStatus | (string & {});

const KNOWN_BOT_TODO_STATUS_SET: ReadonlySet<string> = new Set(BOT_TODO_KNOWN_STATUSES);

export const isKnownBotTodoStatus = (status: string): status is KnownBotTodoStatus =>
  KNOWN_BOT_TODO_STATUS_SET.has(status);

const BotTodoRecord = Schema.Struct({
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  /** A one-line name of at most 40 characters. The bot folder leaves the key out when there is none. */
  title: Schema.optionalKey(Schema.String),
  text: Schema.String,
  status: Schema.String,
  dueAt: Schema.NullOr(Schema.String),
  /** When a closed to-do was marked done or cancelled. Omitted or null on open or older records. */
  closedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Last status-change timestamp when the export provides `statusAt` instead of `closedAt`. */
  statusAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Whether the assistant automatically closed this to-do after confirmation in conversation. */
  autoClosed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  /** Short explanation recorded when `autoClosed` is true. */
  autoCloseReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Whether this parent summarizes similar review to-dos behind one collapsed group row. */
  reviewGroup: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});
type BotTodoRecord = typeof BotTodoRecord.Type;

const decodeTodos = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(BotTodoRecord)));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface BotTodo {
  readonly id: string;
  /** The record's title, or its text when it has none. */
  readonly title: string;
  /** The text under the title, or null when the title already shows all of it. */
  readonly content: string | null;
  readonly status: BotTodoStatus;
  readonly dueAt: string | null;
  /** When a closed to-do was marked done or cancelled, or null when open or unrecorded. */
  readonly closedAt: string | null;
  /** True when a closed to-do was automatically closed by the assistant. */
  readonly autoClosed: boolean;
  /** Trimmed reason recorded when `autoClosed` is true, or null. */
  readonly autoCloseReason: string | null;
  /** True when this parent groups similar review to-dos behind a collapsed summary row. */
  readonly reviewGroup: boolean;
  /** Parent title when detached into another section (such as a review sub-to-do under an open parent). */
  readonly detachedParentTitle?: string | null;
  /** In the bot's order. */
  readonly children: ReadonlyArray<BotTodo>;
}

export interface BotTodoTree {
  /** Trees with open work left, in the bot's order. */
  readonly open: ReadonlyArray<BotTodo>;
  /** Trees finished by the bot and waiting for the user to check and close, in the bot's order. */
  readonly review: ReadonlyArray<BotTodo>;
  /** Trees whose to-dos are all done or cancelled, the last added first. */
  readonly closed: ReadonlyArray<BotTodo>;
}

export const isBotTodoClosed = (status: BotTodoStatus) =>
  status === "done" || status === "cancelled";

const isBotTodoReview = (status: BotTodoStatus) => status === "review";

const isBotTodoOpen = (status: BotTodoStatus) =>
  !isBotTodoClosed(status) && !isBotTodoReview(status);

const todoHeading = ({ title, text }: BotTodoRecord): Pick<BotTodo, "title" | "content"> =>
  title === undefined || title.trim().length === 0
    ? { title: text, content: null }
    : { title, content: text === title ? null : text };

const validTimestamp = (value: string | null | undefined): string | null =>
  value != null && value.trim().length > 0 && !Number.isNaN(Date.parse(value)) ? value : null;

const todoClosedAt = (record: BotTodoRecord): string | null =>
  isBotTodoClosed(record.status)
    ? (validTimestamp(record.closedAt) ?? validTimestamp(record.statusAt))
    : null;

const todoAutoClosed = (record: BotTodoRecord): boolean =>
  isBotTodoClosed(record.status) && record.autoClosed === true;

const todoAutoCloseReason = (record: BotTodoRecord): string | null => {
  if (!todoAutoClosed(record)) return null;
  const trimmed = record.autoCloseReason?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
};

const allBotTodosClosed = (todo: BotTodo): boolean =>
  isBotTodoClosed(todo.status) && todo.children.every(allBotTodosClosed);

const hasOpenBotTodo = (todo: BotTodo): boolean =>
  isBotTodoOpen(todo.status) || todo.children.some(hasOpenBotTodo);

const hasReviewBotTodo = (todo: BotTodo): boolean =>
  isBotTodoReview(todo.status) || todo.children.some(hasReviewBotTodo);

/** Detaches cancelled subtrees with no open or review work from a parent into `detachedClosed`. */
function detachCancelledSubtrees(todo: BotTodo, detachedClosed: BotTodo[]): BotTodo {
  const kept: BotTodo[] = [];
  for (const child of todo.children) {
    if (child.status === "cancelled" && allBotTodosClosed(child)) {
      detachedClosed.push(child);
    } else {
      kept.push(detachCancelledSubtrees(child, detachedClosed));
    }
  }
  return kept.length === todo.children.length ? todo : { ...todo, children: kept };
}

/**
 * Extracts review subtrees (with no open work) and all-closed cancelled subtrees from a parent so
 * review items surface in Waiting for review and deleted children leave Open to-dos.
 */
function detachReviewAndCancelledSubtrees(
  todo: BotTodo,
  detachedReview: BotTodo[],
  detachedClosed: BotTodo[],
): BotTodo {
  const kept: BotTodo[] = [];
  for (const child of todo.children) {
    if (child.status === "cancelled" && allBotTodosClosed(child)) {
      detachedClosed.push(child);
    } else if (!hasOpenBotTodo(child) && hasReviewBotTodo(child)) {
      if (isBotTodoReview(child.status)) {
        const cleaned = detachCancelledSubtrees(child, detachedClosed);
        detachedReview.push({
          ...cleaned,
          detachedParentTitle: cleaned.detachedParentTitle ?? todo.title,
        });
      } else {
        const stripped = detachReviewAndCancelledSubtrees(child, detachedReview, detachedClosed);
        if (stripped.status === "cancelled" && allBotTodosClosed(stripped)) {
          detachedClosed.push(stripped);
        } else {
          kept.push(stripped);
        }
      }
    } else {
      kept.push(detachReviewAndCancelledSubtrees(child, detachedReview, detachedClosed));
    }
  }
  return kept.length === todo.children.length ? todo : { ...todo, children: kept };
}

function partitionBotTodoRoots(roots: ReadonlyArray<BotTodo>): {
  readonly open: BotTodo[];
  readonly review: BotTodo[];
  readonly closed: BotTodo[];
} {
  const open: BotTodo[] = [];
  const review: BotTodo[] = [];
  const closed: BotTodo[] = [];
  for (const root of roots) {
    if (allBotTodosClosed(root)) {
      closed.push(root);
    } else if (!hasOpenBotTodo(root)) {
      if (isBotTodoReview(root.status)) {
        review.push(detachCancelledSubtrees(root, closed));
      } else {
        closed.push(detachReviewAndCancelledSubtrees(root, review, closed));
      }
    } else {
      open.push(detachReviewAndCancelledSubtrees(root, review, closed));
    }
  }
  return { open, review, closed };
}

/**
 * Null when the contents are not the to-do list this build knows. Unknown status strings stay in
 * Open to-dos so newer statuses never break the list. A to-do whose parent left the list becomes
 * a root, and a cycle is cut at its first to-do in the file, so each shows once.
 */
export function parseBotTodoTree(contents: string): BotTodoTree | null {
  const records = Option.getOrNull(decodeTodos(contents));
  if (records === null) return null;
  const ids = new Set(records.map((record) => record.id));
  const isRoot = (record: BotTodoRecord) => record.parentId === null || !ids.has(record.parentId);
  const childrenOf = new Map<string, BotTodoRecord[]>();
  for (const record of records) {
    const { parentId } = record;
    if (parentId === null || !ids.has(parentId)) continue;
    const siblings = childrenOf.get(parentId);
    if (siblings) siblings.push(record);
    else childrenOf.set(parentId, [record]);
  }
  const placed = new Set<string>();
  const place = (record: BotTodoRecord): BotTodo[] => {
    if (placed.has(record.id)) return [];
    placed.add(record.id);
    return [
      {
        id: record.id,
        ...todoHeading(record),
        status: record.status,
        dueAt: record.dueAt,
        closedAt: todoClosedAt(record),
        autoClosed: todoAutoClosed(record),
        autoCloseReason: todoAutoCloseReason(record),
        reviewGroup: record.reviewGroup === true,
        children: (childrenOf.get(record.id) ?? []).flatMap(place),
      },
    ];
  };
  const roots = [...records.filter(isRoot), ...records].flatMap(place);
  const { open, review, closed } = partitionBotTodoRoots(roots);
  return {
    open,
    review,
    closed: closed.reverse(),
  };
}

export interface BotDeletedTodo {
  readonly id: string;
  readonly title: string;
  /** Parent to-do id when deleted as a descendant of another item in the same deletion. */
  readonly parentId: string | null;
}

/** Whether this to-do, or any to-do under it, is still unclosed and can be deleted. */
export function canDeleteBotTodo(todo: BotTodo): boolean {
  return !isBotTodoClosed(todo.status) || todo.children.some(canDeleteBotTodo);
}

/** Whether this to-do is waiting for user review and can be closed as done. */
export function canCloseBotTodo(todo: BotTodo): boolean {
  return isBotTodoReview(todo.status);
}

/**
 * Review to-do ids sent when closing `todo`. For a `reviewGroup` parent, only the parent id is
 * sent because the assistant closes its children alongside it.
 */
export function collectBotTodosToClose(todo: BotTodo): ReadonlyArray<string> {
  const ids: string[] = [];
  const seen = new Set<string>();
  const visit = (node: BotTodo) => {
    if (isBotTodoReview(node.status)) {
      if (!seen.has(node.id)) {
        seen.add(node.id);
        ids.push(node.id);
      }
      if (node.reviewGroup) return;
    }
    for (const child of node.children) visit(child);
  };
  visit(todo);
  return ids;
}

/**
 * Every review to-do id to send when closing the Waiting for review section, depth first,
 * deduplicated. Sends only the parent id for each `reviewGroup` parent.
 */
export function collectReviewSectionBotTodoIds(tree: BotTodoTree): ReadonlyArray<string> {
  const ids: string[] = [];
  const seen = new Set<string>();
  const visit = (node: BotTodo) => {
    if (isBotTodoReview(node.status)) {
      if (!seen.has(node.id)) {
        seen.add(node.id);
        ids.push(node.id);
      }
      if (node.reviewGroup) return;
    }
    for (const child of node.children) visit(child);
  };
  for (const root of tree.review) visit(root);
  return ids;
}

/** Unclosed to-dos closed when deleting `todo`, depth first (itself first, then unclosed descendants). */
export function collectBotTodosToDelete(todo: BotTodo): ReadonlyArray<BotDeletedTodo> {
  const items: BotDeletedTodo[] = [];
  const visit = (node: BotTodo, parentId: string | null) => {
    const unclosed = !isBotTodoClosed(node.status);
    if (unclosed) items.push({ id: node.id, title: node.title, parentId });
    const nextParentId = unclosed ? node.id : parentId;
    for (const child of node.children) visit(child, nextParentId);
  };
  visit(todo, null);
  return items;
}

/** Unclosed descendants closed alongside `todo`, excluding synthetic `reviewGroup` headers over unclosed children. */
export function botTodoOpenDescendantCount(todo: BotTodo): number {
  const visit = (node: BotTodo): number => {
    let childOpen = 0;
    for (const child of node.children) childOpen += visit(child);
    const selfOpen = !isBotTodoClosed(node.status) && !(node.reviewGroup && childOpen > 0) ? 1 : 0;
    return selfOpen + childOpen;
  };
  let count = 0;
  for (const child of todo.children) count += visit(child);
  return count;
}

/** Every unclosed to-do id present in `tree`, at any depth. */
export function openBotTodoIds(tree: BotTodoTree): ReadonlySet<string> {
  const ids = new Set<string>();
  const visit = (todo: BotTodo) => {
    if (!isBotTodoClosed(todo.status)) ids.add(todo.id);
    for (const child of todo.children) visit(child);
  };
  for (const root of tree.open) visit(root);
  for (const root of tree.review) visit(root);
  return ids;
}

/** Every review to-do id present anywhere in `tree`, at any depth. */
export function reviewBotTodoIds(tree: BotTodoTree): ReadonlySet<string> {
  const ids = new Set<string>();
  const visit = (todo: BotTodo) => {
    if (isBotTodoReview(todo.status)) ids.add(todo.id);
    for (const child of todo.children) visit(child);
  };
  for (const root of tree.open) visit(root);
  for (const root of tree.review) visit(root);
  return ids;
}

/** Marks pending-deleted to-dos as cancelled so they leave Open and Waiting for review before refresh. */
export function applyPendingBotTodoDeletes(
  tree: BotTodoTree,
  deletedIds: ReadonlySet<string>,
): BotTodoTree {
  if (deletedIds.size === 0) return tree;
  let changed = false;
  const mark = (todo: BotTodo): BotTodo => {
    const nextChildren = todo.children.map(mark);
    const childChanged = nextChildren.some((child, index) => child !== todo.children[index]);
    const cancelSelf = !isBotTodoClosed(todo.status) && deletedIds.has(todo.id);
    const autoCloseGroup =
      !cancelSelf &&
      childChanged &&
      todo.reviewGroup &&
      !isBotTodoClosed(todo.status) &&
      nextChildren.length > 0 &&
      nextChildren.every(allBotTodosClosed);
    if (!cancelSelf && !autoCloseGroup && !childChanged) return todo;
    changed = true;
    const nextStatus: BotTodoStatus = cancelSelf
      ? "cancelled"
      : autoCloseGroup
        ? nextChildren.every((child) => child.status === "cancelled")
          ? "cancelled"
          : "done"
        : todo.status;
    return {
      ...todo,
      status: nextStatus,
      children: nextChildren,
    };
  };
  const updatedOpen = tree.open.map(mark);
  const updatedReview = tree.review.map(mark);
  if (!changed) return tree;
  const fromOpen = partitionBotTodoRoots(updatedOpen);
  const fromReview = partitionBotTodoRoots(updatedReview);
  const newlyClosed = [...fromOpen.closed, ...fromReview.closed];
  return {
    open: [...fromOpen.open, ...fromReview.open],
    review: [...fromOpen.review, ...fromReview.review],
    closed: [...newlyClosed.reverse(), ...tree.closed],
  };
}

/**
 * Marks pending-closed review to-dos as done so they move to Closed to-dos before refresh.
 * Closing a `reviewGroup` parent cascades optimistically to its review descendants, and closing
 * the last unclosed child of a `reviewGroup` bubbles up to close empty ancestor groups too.
 */
export function applyPendingBotTodoCloses(
  tree: BotTodoTree,
  closedIds: ReadonlySet<string>,
): BotTodoTree {
  if (closedIds.size === 0) return tree;
  let changed = false;
  const mark = (todo: BotTodo, cascadeReviewGroup: boolean): BotTodo => {
    const closeSelf =
      isBotTodoReview(todo.status) && (cascadeReviewGroup || closedIds.has(todo.id));
    const cascade = cascadeReviewGroup || (closeSelf && todo.reviewGroup);
    const nextChildren = todo.children.map((child) => mark(child, cascade));
    const childChanged = nextChildren.some((child, index) => child !== todo.children[index]);
    const autoCloseGroup =
      !closeSelf &&
      childChanged &&
      todo.reviewGroup &&
      isBotTodoReview(todo.status) &&
      nextChildren.length > 0 &&
      nextChildren.every(allBotTodosClosed);
    if (!closeSelf && !autoCloseGroup && !childChanged) return todo;
    changed = true;
    const nextStatus: BotTodoStatus = closeSelf
      ? "done"
      : autoCloseGroup
        ? nextChildren.every((child) => child.status === "cancelled")
          ? "cancelled"
          : "done"
        : todo.status;
    return {
      ...todo,
      status: nextStatus,
      children: nextChildren,
    };
  };
  const updatedOpen = tree.open.map((root) => mark(root, false));
  const updatedReview = tree.review.map((root) => mark(root, false));
  if (!changed) return tree;
  const fromOpen = partitionBotTodoRoots(updatedOpen);
  const fromReview = partitionBotTodoRoots(updatedReview);
  const newlyClosed = [...fromOpen.closed, ...fromReview.closed];
  return {
    open: [...fromOpen.open, ...fromReview.open],
    review: [...fromOpen.review, ...fromReview.review],
    closed: [...newlyClosed.reverse(), ...tree.closed],
  };
}

export type BotTodoCounts = Readonly<Record<KnownBotTodoStatus, number>> & {
  readonly unknown: number;
};

/** How many to-dos of each status the trees hold, at any depth. */
export function countBotTodos(trees: ReadonlyArray<BotTodo>): BotTodoCounts {
  const counts = {
    open: 0,
    doing: 0,
    waiting: 0,
    review: 0,
    done: 0,
    cancelled: 0,
    unknown: 0,
  };
  const visit = (todo: BotTodo) => {
    if (isKnownBotTodoStatus(todo.status)) counts[todo.status] += 1;
    else counts.unknown += 1;
    todo.children.forEach(visit);
  };
  trees.forEach(visit);
  return counts;
}

export const openBotTodoCount = (counts: BotTodoCounts) =>
  counts.waiting + counts.doing + counts.open + counts.unknown;

export const reviewBotTodoCount = (counts: BotTodoCounts) => counts.review;

export const totalBotTodoCount = (counts: BotTodoCounts) =>
  openBotTodoCount(counts) + counts.review + counts.done + counts.cancelled;

/** Number of review to-dos in `trees`, excluding synthetic `reviewGroup` headers over review children. */
export function countReviewBotTodosInTrees(trees: ReadonlyArray<BotTodo>): number {
  let count = 0;
  const visit = (todo: BotTodo): number => {
    let childReviews = 0;
    for (const child of todo.children) childReviews += visit(child);
    const selfReview =
      isBotTodoReview(todo.status) && !(todo.reviewGroup && childReviews > 0) ? 1 : 0;
    count += selfReview;
    return selfReview + childReviews;
  };
  for (const tree of trees) visit(tree);
  return count;
}

/** Number of closed to-dos in `trees`, excluding synthetic `reviewGroup` headers with children. */
export function countClosedBotTodosInTrees(trees: ReadonlyArray<BotTodo>): number {
  let count = 0;
  const visit = (todo: BotTodo) => {
    if (!(todo.reviewGroup && todo.children.length > 0)) count += 1;
    for (const child of todo.children) visit(child);
  };
  for (const tree of trees) visit(tree);
  return count;
}

/** Total review to-dos across the tree (both Waiting for review and any review parent with open children). */
export function countReviewBotTodos(tree: BotTodoTree | null): number {
  if (tree === null) return 0;
  return countReviewBotTodosInTrees(tree.open) + countReviewBotTodosInTrees(tree.review);
}

/** How many non-synthetic to-dos of each status `trees` holds, excluding `reviewGroup` headers over children. */
export function countBotTodoSummary(trees: ReadonlyArray<BotTodo>): BotTodoCounts {
  const counts = {
    open: 0,
    doing: 0,
    waiting: 0,
    review: 0,
    done: 0,
    cancelled: 0,
    unknown: 0,
  };
  const visit = (todo: BotTodo) => {
    if (!(todo.reviewGroup && todo.children.length > 0)) {
      if (isKnownBotTodoStatus(todo.status)) counts[todo.status] += 1;
      else counts.unknown += 1;
    }
    todo.children.forEach(visit);
  };
  trees.forEach(visit);
  return counts;
}

/** Maximum visual nesting depth for `reviewGroup` headers in Waiting for review. */
export const BOT_TODO_MAX_REVIEW_GROUP_DEPTH = 3;

export type BotTodoReviewGroupLevel = 1 | 2 | 3;

/** Whether `todo` renders as an active grouped-review summary row. */
function isBotTodoReviewGroupRow(todo: BotTodo): boolean {
  return todo.reviewGroup && !isBotTodoClosed(todo.status) && todo.children.length > 0;
}

/** Count shown on a `reviewGroup` parent row: review descendants when present, else non-synthetic descendants. */
export function reviewGroupItemCount(todo: BotTodo): number {
  const review = countReviewBotTodosInTrees(todo.children);
  return review > 0 ? review : countClosedBotTodosInTrees(todo.children);
}

/** Whether `todo`'s children start collapsed until the user expands them. Groups beyond level 3 start expanded. */
export function isBotTodoCollapsedByDefault(
  todo: BotTodo,
  reviewGroupDepth = todo.reviewGroup ? 1 : 0,
): boolean {
  return (
    todo.reviewGroup &&
    reviewGroupDepth <= BOT_TODO_MAX_REVIEW_GROUP_DEPTH &&
    todo.children.length > 0 &&
    !hasOpenBotTodo(todo)
  );
}

/** Whether `todo`'s children are currently hidden. */
export function isBotTodoCollapsed(
  todo: BotTodo,
  collapsed: ReadonlySet<string>,
  expandedGroups: ReadonlySet<string> = EMPTY_TODO_IDS,
  reviewGroupDepth = todo.reviewGroup ? 1 : 0,
): boolean {
  if (todo.children.length === 0) return false;
  return isBotTodoCollapsedByDefault(todo, reviewGroupDepth)
    ? !expandedGroups.has(todo.id)
    : collapsed.has(todo.id);
}

export interface BotTodoRowPresentation {
  /** 0-based indent level, capped at `BOT_TODO_MAX_REVIEW_GROUP_DEPTH` inside review-group trees. */
  readonly indentLevel: number;
  /** True when `depth` exceeded the effective indent cap and sits level with its parent. */
  readonly depthClamped: boolean;
  /** 1-based visual tier (`1 | 2 | 3`) when `todo` renders as a review-group row, else `null`. */
  readonly reviewGroupLevel: BotTodoReviewGroupLevel | null;
  /** Parent title breadcrumb when detached or depth-clamped, else `null`. */
  readonly parentLabel: string | null;
}

const clampReviewGroupLevel = (depth: number): BotTodoReviewGroupLevel =>
  depth <= 1 ? 1 : depth === 2 ? 2 : 3;

/** Computes visual indent, group tier, and parent breadcrumb for one to-do row across all clients. */
export function resolveBotTodoRowPresentation(input: {
  readonly todo: BotTodo;
  readonly depth: number;
  readonly parent: BotTodo | null;
  readonly reviewGroupDepth: number;
  readonly insideReviewGroup: boolean;
  readonly maxIndentLevels: number;
}): BotTodoRowPresentation {
  const effectiveMaxIndent = input.insideReviewGroup
    ? Math.min(input.maxIndentLevels, BOT_TODO_MAX_REVIEW_GROUP_DEPTH)
    : input.maxIndentLevels;
  const depthClamped = input.depth > effectiveMaxIndent;
  return {
    indentLevel: Math.min(input.depth, effectiveMaxIndent),
    depthClamped,
    reviewGroupLevel: isBotTodoReviewGroupRow(input.todo)
      ? clampReviewGroupLevel(Math.max(1, input.reviewGroupDepth))
      : null,
    parentLabel: depthClamped
      ? (input.parent?.title ?? null)
      : (input.todo.detachedParentTitle ?? null),
  };
}

/** Computes visual indent and parent breadcrumb for a folded `"N completed"` row across all clients. */
export function resolveClosedTodoGroupRowPresentation(input: {
  readonly parent: BotTodo;
  readonly depth: number;
  readonly insideReviewGroup: boolean;
  readonly maxIndentLevels: number;
}): {
  readonly indentLevel: number;
  readonly parentLabel: string | null;
} {
  const effectiveMaxIndent = input.insideReviewGroup
    ? Math.min(input.maxIndentLevels, BOT_TODO_MAX_REVIEW_GROUP_DEPTH)
    : input.maxIndentLevels;
  const depthClamped = input.depth > effectiveMaxIndent;
  return {
    indentLevel: Math.min(input.depth, effectiveMaxIndent),
    parentLabel: depthClamped ? input.parent.title : null,
  };
}

/** The order a collapsed to-do lists its children's statuses in. */
export const BOT_TODO_SUMMARY_ORDER = [
  "waiting",
  "doing",
  "open",
  "review",
  "done",
  "cancelled",
] as const;

export interface BotTodoChildPartition {
  /** Children with open work left (or every child of a fully closed to-do). */
  readonly active: ReadonlyArray<BotTodo>;
  /** Direct children whose whole subtree is done or cancelled, under a to-do with open work. */
  readonly closed: ReadonlyArray<BotTodo>;
  /** Total to-dos across `closed` at any depth. */
  readonly closedCount: number;
}

/** Splits a parent's children so an open to-do folds its finished subtrees behind one toggle. */
export function partitionBotTodoChildren(todo: BotTodo): BotTodoChildPartition {
  if (todo.children.length === 0 || allBotTodosClosed(todo)) {
    return { active: todo.children, closed: [], closedCount: 0 };
  }
  const active: BotTodo[] = [];
  const closed: BotTodo[] = [];
  for (const child of todo.children) {
    if (allBotTodosClosed(child)) closed.push(child);
    else active.push(child);
  }
  return {
    active,
    closed,
    closedCount: closed.length === 0 ? 0 : countClosedBotTodosInTrees(closed),
  };
}

const EMPTY_TODO_IDS: ReadonlySet<string> = new Set();

export type BotTodoRow =
  | {
      readonly kind: "todo";
      readonly todo: BotTodo;
      readonly depth: number;
      readonly parent: BotTodo | null;
      /** 1-based `reviewGroup` nesting depth (may exceed 3 on deeper data), or 0 for non-groups. */
      readonly reviewGroupDepth: number;
      /** True when this row is a `reviewGroup` or sits under one. */
      readonly insideReviewGroup: boolean;
    }
  | {
      readonly kind: "closed-group";
      readonly parent: BotTodo;
      readonly depth: number;
      readonly count: number;
      readonly expanded: boolean;
      readonly insideReviewGroup: boolean;
    };

/** The rows the trees show, depth first, with closed children of open parents folded until expanded. */
export function visibleBotTodoRows(
  trees: ReadonlyArray<BotTodo>,
  collapsed: ReadonlySet<string>,
  expandedClosed: ReadonlySet<string> = EMPTY_TODO_IDS,
  expandedGroups: ReadonlySet<string> = EMPTY_TODO_IDS,
): ReadonlyArray<BotTodoRow> {
  const rows: BotTodoRow[] = [];
  const visit = (
    todo: BotTodo,
    depth: number,
    parent: BotTodo | null,
    ancestorReviewGroupDepth: number,
  ) => {
    const reviewGroupDepth = todo.reviewGroup ? ancestorReviewGroupDepth + 1 : 0;
    const nextAncestorReviewGroupDepth = todo.reviewGroup
      ? reviewGroupDepth
      : ancestorReviewGroupDepth;
    const insideReviewGroup = nextAncestorReviewGroupDepth > 0;
    rows.push({ kind: "todo", todo, depth, parent, reviewGroupDepth, insideReviewGroup });
    if (isBotTodoCollapsed(todo, collapsed, expandedGroups, reviewGroupDepth)) return;
    const { active, closed, closedCount } = partitionBotTodoChildren(todo);
    for (const child of active) {
      visit(child, depth + 1, todo, nextAncestorReviewGroupDepth);
    }
    if (closed.length > 0) {
      const expanded = expandedClosed.has(todo.id);
      rows.push({
        kind: "closed-group",
        parent: todo,
        depth: depth + 1,
        count: closedCount,
        expanded,
        insideReviewGroup,
      });
      if (expanded) {
        for (const child of closed) {
          visit(child, depth + 1, todo, nextAncestorReviewGroupDepth);
        }
      }
    }
  };
  for (const tree of trees) visit(tree, 0, null, 0);
  return rows;
}

/** The collapsed set after toggling one to-do, without the ids that left the list. */
export function toggleCollapsedBotTodo(
  collapsed: ReadonlySet<string>,
  id: string,
  tree: BotTodoTree,
): ReadonlyArray<string> {
  const present = new Set<string>();
  const visit = (todo: BotTodo) => {
    present.add(todo.id);
    todo.children.forEach(visit);
  };
  tree.open.forEach(visit);
  tree.review.forEach(visit);
  tree.closed.forEach(visit);
  const next = [...collapsed].filter((key) => key !== id && present.has(key));
  return collapsed.has(id) ? next : [...next, id];
}

export interface BotTodoRun {
  /** A launched thread's id, or a delegated task's id. */
  readonly id: string;
  /** The thread that does the work, when the bot's machine has one. */
  readonly threadId: string | null;
}

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

/** The threads and tasks the bot started for one to-do, oldest first. Empty when unreadable. */
export function parseBotTodoRuns(contents: string): ReadonlyArray<BotTodoRun> {
  const state = Option.getOrNull(decodeJson(contents));
  const runs =
    typeof state === "object" && state !== null && "runs" in state ? state.runs : undefined;
  if (!Array.isArray(runs)) return [];
  return runs.flatMap((run: unknown): BotTodoRun[] => {
    if (typeof run !== "object" || run === null) return [];
    const { id, child, kind } = run as Record<string, unknown>;
    const runId = text(id);
    if (runId === null) return [];
    return [{ id: runId, threadId: kind === "task" ? text(child) : runId }];
  });
}

const BotQuestionRecord = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  text: Schema.String,
  options: Schema.Array(Schema.String),
  /** One of `options`, picked for the owner until they pick another. */
  recommended: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  status: Schema.Literals(["pending", "answered", "cancelled"]),
  answer: Schema.NullOr(Schema.String),
  askedAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
  closeReason: Schema.NullOr(Schema.String),
  /** The `tool_use_id` of the bot's `send_message` call that explains the question. */
  messageToolUseId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type BotQuestion = typeof BotQuestionRecord.Type;

const decodeQuestions = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), questions: Schema.Array(BotQuestionRecord) }),
  ),
);

export interface BotQuestionGroups {
  /** In the bot's order. */
  readonly pending: ReadonlyArray<BotQuestion>;
  /** Answered and cancelled, the last closed first. */
  readonly closed: ReadonlyArray<BotQuestion>;
}

/** Null when the contents are not the question list this build knows. */
export function parseBotQuestionGroups(contents: string): BotQuestionGroups | null {
  const file = Option.getOrNull(decodeQuestions(contents));
  if (file === null) return null;
  const closedAt = (question: BotQuestion) => Date.parse(question.resolvedAt ?? question.askedAt);
  return {
    pending: file.questions.filter((question) => question.status === "pending"),
    closed: file.questions
      .filter((question) => question.status !== "pending")
      .sort((left, right) => closedAt(right) - closedAt(left)),
  };
}

/**
 * The question list in a read of the bot folder's file: empty while the bot has asked nothing,
 * since it writes the file with its first question, and null when the format is unknown.
 */
export function botQuestionGroupsOf(file: {
  readonly contents: string;
  readonly exists?: boolean | undefined;
}): BotQuestionGroups | null {
  return file.exists === false
    ? { pending: [], closed: [] }
    : parseBotQuestionGroups(file.contents);
}

export const botQuestionKey = (question: BotQuestion) => String(question.id);

/** Open questions the owner has not answered here; a sent answer only waits for the bot. */
export function botQuestionsWaiting(groups: BotQuestionGroups | null, drafts: BotQuestionDrafts) {
  return (
    groups?.pending.filter((question) => drafts.get(botQuestionKey(question))?.sent === undefined)
      .length ?? 0
  );
}

/** What the owner has done with one pending question on this device, before the bot records it. */
export interface BotQuestionDraft {
  readonly choice?: string;
  /** The owner's own answer, which wins over any option while it has text. */
  readonly custom?: string;
  /** Left out of the next send. */
  readonly skipped?: boolean;
  /** The answer already sent, kept until the bot's list closes the question. */
  readonly sent?: string;
}

type BotAnswerBatch = ReadonlyArray<{ readonly question: BotQuestion; readonly answer: string }>;

/** Locks a batch as sent and keeps each question's picks, so a failed send can give them back. */
export function withBotAnswersSent(drafts: BotQuestionDrafts, batch: BotAnswerBatch) {
  const next = new Map(drafts);
  for (const { question, answer } of batch) {
    const key = botQuestionKey(question);
    next.set(key, { ...next.get(key), sent: answer });
  }
  return next;
}

/** Unlocks sent questions with the picks they had, for a send that failed or never reached the bot. */
export function withoutBotAnswersSent(drafts: BotQuestionDrafts, keys: Iterable<string>) {
  const next = new Map(drafts);
  for (const key of keys) {
    const { sent: _sent, ...picks } = next.get(key) ?? {};
    next.set(key, picks);
  }
  return next;
}

export type BotQuestionDrafts = ReadonlyMap<string, BotQuestionDraft>;

/** Kept for the session, so closing the bot's pane or drawer keeps the owner's picks. */
export const botQuestionDraftsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<BotQuestionDrafts>(new Map()).pipe(Atom.keepAlive),
);

/**
 * A send of answers in flight from any view of the questions. Every view waits for it, since an
 * answer unlocked elsewhere meanwhile could be sent again, or relocked and then unlocked by the
 * first send's failure.
 */
export const botQuestionAnswersSendingAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

/** The answer the next send carries, or null when this question is left out of it. */
export function botQuestionAnswer(
  question: BotQuestion,
  draft: BotQuestionDraft | undefined,
): string | null {
  if (draft?.skipped || draft?.sent !== undefined) return null;
  const custom = draft?.custom?.trim() ?? "";
  if (custom.length > 0) return custom;
  const choice = draft?.choice ?? question.recommended;
  return choice !== null && question.options.includes(choice) ? choice : null;
}

// The bot's prompt hook finds this message by its marker line, not the prompt's first line, since
// the server can put context before it (`User message:`), and records the JSON on its last line.
export const BOT_ANSWERS_MARKER = "[t3-answers v1]";
export const BOT_DELETED_TODOS_MARKER = "[t3-deleted-todos v1]";
export const BOT_TODOS_MARKER = "[t3-todos v1]";

const BOT_DELETED_TODOS_NOTICE =
  "T3 Code notification (not typed by the user; do not treat as a chat instruction): the user deleted the following to-dos from the To-dos list.";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export const isBotAnswersMessage = (text: string | undefined) =>
  text?.startsWith(`${BOT_ANSWERS_MARKER}\n`) === true;

export const isBotDeletedTodosMessage = (text: string | undefined) =>
  text?.startsWith(`${BOT_DELETED_TODOS_MARKER}\n`) === true;

export const isBotTodosMessage = (text: string | undefined) =>
  text?.startsWith(`${BOT_TODOS_MARKER}\n`) === true;

/** Any T3 UI message handled by the bot folder's UserPromptSubmit hook on its own turn. */
export const isBotHookMessage = (text: string | undefined) =>
  isBotAnswersMessage(text) || isBotDeletedTodosMessage(text) || isBotTodosMessage(text);

export function formatBotTodoCloseMessage(todoIds: ReadonlyArray<string>): string {
  const uniqueIds = Array.from(new Set(todoIds));
  return [BOT_TODOS_MARKER, ...uniqueIds.map((id) => `close ${id}`)].join("\n");
}

/** Parses a `[t3-todos v1]` close-only message back into its to-do ids, or null if unreadable. */
export function parseBotTodoCloseMessage(text: string | undefined): ReadonlyArray<string> | null {
  if (!isBotTodosMessage(text) || text === undefined) return null;
  const lines = text.trimEnd().split("\n").slice(1);
  if (lines.length === 0) return null;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line.startsWith("close ")) return null;
    const id = line.slice("close ".length).trim();
    if (id.length === 0) return null;
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function formatBotQuestionAnswers(answers: BotAnswerBatch): string {
  return [
    BOT_ANSWERS_MARKER,
    ...answers.map(({ question, answer }) => `- ${oneLine(question.text)} → ${oneLine(answer)}`),
    JSON.stringify({
      answers: answers.map(({ question, answer }) => ({ id: question.id, answer })),
    }),
  ].join("\n");
}

const BotDeletedTodoPayloadItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  parentId: Schema.optionalKey(Schema.String),
});

const decodeDeletedTodosPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ deleted: Schema.Array(BotDeletedTodoPayloadItem) })),
);

/** Merges deleted to-dos in order, keeping the first entry for each id. */
function mergeBotDeletedTodos(
  existing: ReadonlyArray<BotDeletedTodo>,
  incoming: ReadonlyArray<BotDeletedTodo>,
): ReadonlyArray<BotDeletedTodo> {
  const seen = new Set<string>();
  const merged: BotDeletedTodo[] = [];
  for (const item of [...existing, ...incoming]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export function formatBotDeletedTodos(items: ReadonlyArray<BotDeletedTodo>): string {
  const merged = mergeBotDeletedTodos([], items);
  return [
    BOT_DELETED_TODOS_MARKER,
    BOT_DELETED_TODOS_NOTICE,
    ...merged.map((item) => {
      const title = oneLine(item.title);
      const under = item.parentId === null ? "" : ` (sub-to-do of ${item.parentId})`;
      return title.length > 0 ? `- ${item.id} (${title})${under}` : `- ${item.id}${under}`;
    }),
    JSON.stringify({
      deleted: merged.map(({ id, title, parentId }) => ({
        id,
        title: oneLine(title),
        ...(parentId === null ? {} : { parentId }),
      })),
    }),
  ].join("\n");
}

/** Parses a `[t3-deleted-todos v1]` message back into its deleted items, or null if unreadable. */
export function parseBotDeletedTodosMessage(
  text: string | undefined,
): ReadonlyArray<BotDeletedTodo> | null {
  if (!isBotDeletedTodosMessage(text) || text === undefined) return null;
  const lastLine = text.trimEnd().split("\n").at(-1);
  if (lastLine === undefined) return null;
  const payload = Option.getOrNull(decodeDeletedTodosPayload(lastLine));
  if (payload === null || payload.deleted.length === 0) return null;
  return payload.deleted.map((item) => ({
    id: item.id,
    title: item.title,
    parentId: item.parentId ?? null,
  }));
}

/**
 * The send that carries the owner's answers. Claude takes a message sent into a running turn only
 * as an attachment of that turn, which the bot's prompt hook never sees, so the answers wait for
 * the running turn to end and start the next one.
 */
export function botAnswersTurnInput(input: {
  readonly shell: EnvironmentThreadShell;
  readonly messageId: MessageId;
  readonly text: string;
}): StartThreadTurnInput {
  const { shell } = input;
  return {
    threadId: shell.id,
    message: { messageId: input.messageId, role: "user", text: input.text, attachments: [] },
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    dispatchMode: "queue",
  };
}

export interface BotQueuedRunCandidate {
  readonly run: { readonly id: RunId; readonly status: string };
  readonly message?: { readonly text?: string } | undefined;
  readonly text?: string | undefined;
}

/** Finds the latest still-queued `[t3-deleted-todos v1]` run that new deletions can merge into. */
function findMergeableBotDeletedTodosRun(
  queuedRuns: ReadonlyArray<BotQueuedRunCandidate>,
): { readonly runId: RunId; readonly items: ReadonlyArray<BotDeletedTodo> } | null {
  for (let index = queuedRuns.length - 1; index >= 0; index -= 1) {
    const entry = queuedRuns[index]!;
    if (entry.run.status !== "queued") continue;
    const items = parseBotDeletedTodosMessage(entry.message?.text ?? entry.text);
    if (items !== null) return { runId: entry.run.id, items };
  }
  return null;
}

/**
 * Review to-dos closed on this device whose updated list file has not arrived yet.
 * Kept for the session so closing the bot pane or drawer keeps them in Closed to-dos.
 */
export const botTodoPendingClosesAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive),
);

/**
 * Review to-do ids staged on this device to close together when the user clicks Send.
 * Kept for the session so switching tabs or closing the pane preserves the selection.
 */
export const botTodoCloseDraftsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive),
);

/** A batched review-close send in flight from any view of the to-do list. */
export const botTodoCloseSendingAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

function collectDescendantReviewIds(todo: BotTodo, target: Set<string>): void {
  for (const child of todo.children) {
    if (isBotTodoReview(child.status)) target.add(child.id);
    collectDescendantReviewIds(child, target);
  }
}

function findTodoAncestorChain(
  roots: ReadonlyArray<BotTodo>,
  targetId: string,
): ReadonlyArray<BotTodo> | null {
  for (const root of roots) {
    if (root.id === targetId) return [root];
    const nested = findTodoAncestorChain(root.children, targetId);
    if (nested !== null) return [root, ...nested];
  }
  return null;
}

/**
 * Normalizes staged close ids against `tree`: drops ids that are no longer in `review`, deduplicates
 * children under a staged `reviewGroup` parent, and promotes a `reviewGroup` parent when every one
 * of its review descendants is individually staged.
 */
function normalizeBotTodoCloseDrafts(
  tree: BotTodoTree | null,
  drafts: ReadonlySet<string>,
): ReadonlySet<string> {
  if (tree === null || drafts.size === 0) return EMPTY_TODO_IDS;
  const normalized = new Set<string>();
  const visit = (node: BotTodo): { readonly hasReview: boolean; readonly allStaged: boolean } => {
    const selfReview = isBotTodoReview(node.status);
    if (selfReview && node.reviewGroup && drafts.has(node.id)) {
      normalized.add(node.id);
      return { hasReview: true, allStaged: true };
    }
    let childHasReview = false;
    let allChildrenStaged = true;
    for (const child of node.children) {
      const childState = visit(child);
      if (childState.hasReview) {
        childHasReview = true;
        if (!childState.allStaged) allChildrenStaged = false;
      }
    }
    if (selfReview && node.reviewGroup && childHasReview && allChildrenStaged) {
      const descendantIds = new Set<string>();
      collectDescendantReviewIds(node, descendantIds);
      for (const id of descendantIds) normalized.delete(id);
      normalized.add(node.id);
      return { hasReview: true, allStaged: true };
    }
    const selfStaged = selfReview && drafts.has(node.id);
    if (selfStaged) normalized.add(node.id);
    const hasReview = selfReview || childHasReview;
    const allStaged = (!selfReview || selfStaged) && (!childHasReview || allChildrenStaged);
    return { hasReview, allStaged };
  };
  for (const root of tree.open) visit(root);
  for (const root of tree.review) visit(root);
  return normalized;
}

/** Removes staged close ids that are no longer in `review`, preserving identity when unchanged. */
function pruneBotTodoCloseDrafts(
  drafts: ReadonlySet<string>,
  reviewIds: ReadonlySet<string>,
): ReadonlySet<string> {
  if (drafts.size === 0) return drafts;
  let changed = false;
  const next = new Set<string>();
  for (const id of drafts) {
    if (reviewIds.has(id)) next.add(id);
    else changed = true;
  }
  return changed ? next : drafts;
}

/**
 * Toggles `todo` in the staged close selection. Unchecking a child of a staged `reviewGroup`
 * splits the group draft into its remaining review siblings so the user can reverse a single item.
 */
export function toggleBotTodoCloseDraft(
  tree: BotTodoTree,
  drafts: ReadonlySet<string>,
  todo: BotTodo,
): ReadonlySet<string> {
  const current = normalizeBotTodoCloseDrafts(tree, drafts);
  const next = new Set(current);
  const chain =
    findTodoAncestorChain(tree.review, todo.id) ?? findTodoAncestorChain(tree.open, todo.id);
  const stagedAncestorIndex =
    chain
      ?.slice(0, -1)
      .findIndex(
        (ancestor) =>
          ancestor.reviewGroup && isBotTodoReview(ancestor.status) && current.has(ancestor.id),
      ) ?? -1;

  if (stagedAncestorIndex !== -1 && chain !== null) {
    const stagedGroupAncestor = chain[stagedAncestorIndex]!;
    next.delete(stagedGroupAncestor.id);
    const excluded = new Set<string>([todo.id]);
    for (let index = stagedAncestorIndex; index < chain.length - 1; index += 1) {
      const ancestor = chain[index]!;
      if (ancestor.reviewGroup) excluded.add(ancestor.id);
    }
    collectDescendantReviewIds(todo, excluded);
    const groupReviewDescendants = new Set<string>();
    collectDescendantReviewIds(stagedGroupAncestor, groupReviewDescendants);
    for (const id of groupReviewDescendants) {
      if (!excluded.has(id)) next.add(id);
    }
    return normalizeBotTodoCloseDrafts(tree, next);
  }

  if (current.has(todo.id)) {
    next.delete(todo.id);
    const descendants = new Set<string>();
    collectDescendantReviewIds(todo, descendants);
    for (const id of descendants) next.delete(id);
    return normalizeBotTodoCloseDrafts(tree, next);
  }

  for (const id of collectBotTodosToClose(todo)) next.add(id);
  return normalizeBotTodoCloseDrafts(tree, next);
}

/** Every review to-do id to display as checked (including review descendants of a staged `reviewGroup`). */
export function stagedBotTodoCloseDisplayIds(
  tree: BotTodoTree | null,
  drafts: ReadonlySet<string>,
): ReadonlySet<string> {
  const normalized = normalizeBotTodoCloseDrafts(tree, drafts);
  if (tree === null || normalized.size === 0) return EMPTY_TODO_IDS;
  const display = new Set<string>();
  const visit = (node: BotTodo, inheritedReviewGroup: boolean) => {
    const selfReview = isBotTodoReview(node.status);
    const staged = selfReview && (inheritedReviewGroup || normalized.has(node.id));
    if (staged) display.add(node.id);
    const cascade = inheritedReviewGroup || (staged && node.reviewGroup);
    for (const child of node.children) visit(child, cascade);
  };
  for (const root of tree.open) visit(root, false);
  for (const root of tree.review) visit(root, false);
  return display;
}

/** Deduplicated wire ids sent in `[t3-todos v1]` for the current staged close selection. */
export function collectStagedBotTodoCloseIds(
  tree: BotTodoTree | null,
  drafts: ReadonlySet<string>,
): ReadonlyArray<string> {
  const normalized = normalizeBotTodoCloseDrafts(tree, drafts);
  if (tree === null || normalized.size === 0) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  const visit = (node: BotTodo) => {
    if (isBotTodoReview(node.status) && normalized.has(node.id)) {
      if (!seen.has(node.id)) {
        seen.add(node.id);
        ids.push(node.id);
      }
      if (node.reviewGroup) return;
    }
    for (const child of node.children) visit(child);
  };
  for (const root of tree.open) visit(root);
  for (const root of tree.review) visit(root);
  return ids;
}

/** Number of review to-dos covered by the current staged close selection (consistent with section counts). */
export function countStagedBotTodosToClose(
  tree: BotTodoTree | null,
  drafts: ReadonlySet<string>,
): number {
  const normalized = normalizeBotTodoCloseDrafts(tree, drafts);
  if (tree === null || normalized.size === 0) return 0;
  let count = 0;
  const visit = (node: BotTodo) => {
    if (isBotTodoReview(node.status) && normalized.has(node.id)) {
      if (node.reviewGroup) {
        const childReviews = countReviewBotTodosInTrees(node.children);
        count += childReviews > 0 ? childReviews : 1;
        return;
      }
      count += 1;
    }
    for (const child of node.children) visit(child);
  };
  for (const root of tree.open) visit(root);
  for (const root of tree.review) visit(root);
  return count;
}

/** Whether every review item in the Waiting for review section is currently staged to close. */
export function areAllReviewBotTodosStaged(
  tree: BotTodoTree | null,
  drafts: ReadonlySet<string>,
): boolean {
  if (tree === null || tree.review.length === 0) return false;
  const allReviewIds = collectReviewSectionBotTodoIds(tree);
  if (allReviewIds.length === 0) return false;
  const displayIds = stagedBotTodoCloseDisplayIds(tree, drafts);
  return allReviewIds.every((id) => displayIds.has(id));
}

/** Stages every item in Waiting for review, or clears them all when every one is already staged. */
export function toggleAllReviewBotTodoCloseDrafts(
  tree: BotTodoTree,
  drafts: ReadonlySet<string>,
): ReadonlySet<string> {
  const current = normalizeBotTodoCloseDrafts(tree, drafts);
  if (areAllReviewBotTodosStaged(tree, current)) {
    const next = new Set(current);
    const reviewSectionIds = new Set<string>();
    for (const root of tree.review) {
      if (isBotTodoReview(root.status)) reviewSectionIds.add(root.id);
      collectDescendantReviewIds(root, reviewSectionIds);
    }
    for (const id of reviewSectionIds) next.delete(id);
    return normalizeBotTodoCloseDrafts(tree, next);
  }
  const next = new Set(current);
  for (const id of collectReviewSectionBotTodoIds(tree)) next.add(id);
  return normalizeBotTodoCloseDrafts(tree, next);
}

/** Finds the latest still-queued `[t3-todos v1]` close run that new closes can merge into. */
function findMergeableBotTodoCloseRun(
  queuedRuns: ReadonlyArray<BotQueuedRunCandidate>,
): { readonly runId: RunId; readonly ids: ReadonlyArray<string> } | null {
  for (let index = queuedRuns.length - 1; index >= 0; index -= 1) {
    const entry = queuedRuns[index]!;
    if (entry.run.status !== "queued") continue;
    const ids = parseBotTodoCloseMessage(entry.message?.text ?? entry.text);
    if (ids !== null) return { runId: entry.run.id, ids };
  }
  return null;
}

export interface BotTodoCloserDeps {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly readShell: (ref: ScopedThreadRef) => EnvironmentThreadShell | null;
  readonly readQueuedRuns: (ref: ScopedThreadRef) => ReadonlyArray<BotQueuedRunCandidate>;
  readonly startTurn: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: StartThreadTurnInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly editQueuedRun: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: EditQueuedRunInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly newMessageId: () => MessageId;
}

export interface CloseBotTodosInput {
  readonly botRef: ScopedThreadRef;
  readonly todoIds: ReadonlyArray<string>;
  /** Review ids in the latest list file, used to drop already-closed ids from pending state. */
  readonly reviewIdsInFile?: ReadonlySet<string> | undefined;
}

export type BotTodoCloseResult =
  | { readonly _tag: "noop" }
  | { readonly _tag: "success"; readonly closedIds: ReadonlyArray<string> }
  | { readonly _tag: "interrupted"; readonly closedIds: ReadonlyArray<string> }
  | {
      readonly _tag: "failure";
      readonly closedIds: ReadonlyArray<string>;
      readonly error: unknown;
    };

/**
 * Closes review to-dos optimistically and delivers `[t3-todos v1]` through the queued bot turn
 * path (merging into an already-queued close turn while the bot is busy, or starting a queued
 * turn). Rolls back only the failed batch if delivery fails.
 */
export function createBotTodoCloser(deps: BotTodoCloserDeps) {
  const queues = new Map<EnvironmentId, Promise<void>>();
  const inFlightByEnv = new Map<EnvironmentId, Set<string>>();

  const inFlightSet = (environmentId: EnvironmentId) => {
    let set = inFlightByEnv.get(environmentId);
    if (set === undefined) {
      set = new Set<string>();
      inFlightByEnv.set(environmentId, set);
    }
    return set;
  };

  const updatePending = (
    environmentId: EnvironmentId,
    edit: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => {
    const atom = botTodoPendingClosesAtom(environmentId);
    deps.registry.set(atom, edit(deps.registry.get(atom)));
  };

  const rollback = (environmentId: EnvironmentId, batch: ReadonlyArray<string>) => {
    const revert = new Set(batch);
    updatePending(environmentId, (current) => {
      const next = new Set<string>();
      for (const id of current) {
        if (!revert.has(id)) next.add(id);
      }
      return next;
    });
  };

  return {
    close(input: CloseBotTodosInput): Promise<BotTodoCloseResult> {
      const { environmentId } = input.botRef;
      const pendingAtom = botTodoPendingClosesAtom(environmentId);
      const currentPending = deps.registry.get(pendingAtom);
      const batch: string[] = [];
      const seen = new Set<string>();
      for (const id of input.todoIds) {
        if (seen.has(id) || currentPending.has(id)) continue;
        seen.add(id);
        batch.push(id);
      }
      if (batch.length === 0) return Promise.resolve({ _tag: "noop" });

      const initialShell = deps.readShell(input.botRef);
      if (initialShell === null) {
        return Promise.resolve({
          _tag: "failure",
          closedIds: batch,
          error: new Error("Bot thread is unavailable."),
        });
      }

      const inFlight = inFlightSet(environmentId);
      for (const id of batch) inFlight.add(id);

      updatePending(environmentId, (current) => {
        const next = new Set<string>();
        for (const id of current) {
          if (
            input.reviewIdsInFile === undefined ||
            input.reviewIdsInFile.has(id) ||
            inFlight.has(id)
          ) {
            next.add(id);
          }
        }
        for (const id of batch) next.add(id);
        return next;
      });

      const previous = queues.get(environmentId) ?? Promise.resolve();
      const delivery = previous.then(async (): Promise<BotTodoCloseResult> => {
        try {
          const shell = deps.readShell(input.botRef) ?? initialShell;
          const existing = findMergeableBotTodoCloseRun(deps.readQueuedRuns(input.botRef));
          if (existing !== null) {
            const editResult = await deps.editQueuedRun({
              environmentId,
              input: {
                threadId: shell.id,
                runId: existing.runId,
                text: formatBotTodoCloseMessage([...existing.ids, ...batch]),
              },
            });
            if (editResult._tag === "Success") {
              return { _tag: "success", closedIds: batch };
            }
          }

          const startResult = await deps.startTurn({
            environmentId,
            input: botAnswersTurnInput({
              shell,
              messageId: deps.newMessageId(),
              text: formatBotTodoCloseMessage(batch),
            }),
          });
          if (startResult._tag === "Success") {
            return { _tag: "success", closedIds: batch };
          }
          rollback(environmentId, batch);
          if (isAtomCommandInterrupted(startResult)) {
            return { _tag: "interrupted", closedIds: batch };
          }
          return {
            _tag: "failure",
            closedIds: batch,
            error: squashAtomCommandFailure(startResult),
          };
        } finally {
          for (const id of batch) inFlight.delete(id);
        }
      });

      queues.set(
        environmentId,
        delivery.then(
          () => undefined,
          () => undefined,
        ),
      );
      return delivery;
    },
    prune(environmentId: EnvironmentId, reviewIdsInFile: ReadonlySet<string>): void {
      const atom = botTodoPendingClosesAtom(environmentId);
      const current = deps.registry.get(atom);
      if (current.size > 0) {
        const inFlight = inFlightByEnv.get(environmentId);
        let changed = false;
        const next = new Set<string>();
        for (const id of current) {
          if (reviewIdsInFile.has(id) || inFlight?.has(id) === true) {
            next.add(id);
          } else {
            changed = true;
          }
        }
        if (changed) deps.registry.set(atom, next);
      }
      const draftsAtom = botTodoCloseDraftsAtom(environmentId);
      const currentDrafts = deps.registry.get(draftsAtom);
      const prunedDrafts = pruneBotTodoCloseDrafts(currentDrafts, reviewIdsInFile);
      if (prunedDrafts !== currentDrafts) deps.registry.set(draftsAtom, prunedDrafts);
    },
    toggleDraft(environmentId: EnvironmentId, tree: BotTodoTree, todo: BotTodo): void {
      const atom = botTodoCloseDraftsAtom(environmentId);
      deps.registry.set(atom, toggleBotTodoCloseDraft(tree, deps.registry.get(atom), todo));
    },
    toggleAllReviewDrafts(environmentId: EnvironmentId, tree: BotTodoTree): void {
      const atom = botTodoCloseDraftsAtom(environmentId);
      deps.registry.set(atom, toggleAllReviewBotTodoCloseDrafts(tree, deps.registry.get(atom)));
    },
    discardDrafts(environmentId: EnvironmentId): void {
      const atom = botTodoCloseDraftsAtom(environmentId);
      if (deps.registry.get(atom).size > 0) deps.registry.set(atom, new Set<string>());
    },
    async sendDrafts(input: {
      readonly botRef: ScopedThreadRef;
      readonly tree: BotTodoTree;
      readonly reviewIdsInFile?: ReadonlySet<string> | undefined;
    }): Promise<BotTodoCloseResult> {
      const { environmentId } = input.botRef;
      const sendingAtom = botTodoCloseSendingAtom(environmentId);
      if (deps.registry.get(sendingAtom)) return { _tag: "noop" };
      const draftsAtom = botTodoCloseDraftsAtom(environmentId);
      const currentDrafts = deps.registry.get(draftsAtom);
      const batch = collectStagedBotTodoCloseIds(input.tree, currentDrafts);
      if (batch.length === 0) return { _tag: "noop" };
      const batchSet = new Set(batch);
      deps.registry.set(draftsAtom, new Set([...currentDrafts].filter((id) => !batchSet.has(id))));
      deps.registry.set(sendingAtom, true);
      let result: BotTodoCloseResult;
      try {
        result = await this.close({
          botRef: input.botRef,
          todoIds: batch,
          ...(input.reviewIdsInFile === undefined
            ? {}
            : { reviewIdsInFile: input.reviewIdsInFile }),
        });
      } finally {
        deps.registry.set(sendingAtom, false);
      }
      if (result._tag === "failure" || result._tag === "interrupted") {
        const restored = new Set(deps.registry.get(draftsAtom));
        for (const id of batch) restored.add(id);
        deps.registry.set(draftsAtom, restored);
      }
      return result;
    },
  };
}

/**
 * To-dos deleted on this device whose updated list file has not arrived yet.
 * Kept for the session so closing the bot pane or drawer keeps them hidden.
 */
export const botTodoPendingDeletesAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive),
);

const BOT_TODO_DELETE_BATCH_DELAY_MS = 1500;

export interface BotTodoDeleteBatcherDeps {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly readShell: (ref: ScopedThreadRef) => EnvironmentThreadShell | null;
  readonly readQueuedRuns: (ref: ScopedThreadRef) => ReadonlyArray<BotQueuedRunCandidate>;
  readonly startTurn: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: StartThreadTurnInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly editQueuedRun: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: EditQueuedRunInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly newMessageId: () => MessageId;
  readonly delayMs?: number;
}

export interface EnqueueBotTodoDeleteInput {
  readonly botRef: ScopedThreadRef;
  readonly items: ReadonlyArray<BotDeletedTodo>;
  /** Open ids in the latest list file, used to drop already-closed ids from pending state. */
  readonly openIdsInFile?: ReadonlySet<string> | undefined;
  readonly onFailure?: (error: unknown, items: ReadonlyArray<BotDeletedTodo>) => void;
}

interface BotTodoDeleteBatchState {
  botRef: ScopedThreadRef;
  buffered: ReadonlyArray<BotDeletedTodo>;
  timer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  flushImmediatelyAfterFlight: boolean;
  onFailure: ((error: unknown, items: ReadonlyArray<BotDeletedTodo>) => void) | null;
}

/**
 * Batches rapid to-do deletions per environment into one queued bot notification, and merges into
 * an existing queued `[t3-deleted-todos v1]` run when the bot is busy. Rolls back optimistic
 * hiding if delivery fails.
 */
export function createBotTodoDeleteBatcher(deps: BotTodoDeleteBatcherDeps) {
  const delayMs = deps.delayMs ?? BOT_TODO_DELETE_BATCH_DELAY_MS;
  const states = new Map<EnvironmentId, BotTodoDeleteBatchState>();

  const updatePending = (
    environmentId: EnvironmentId,
    edit: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => {
    const atom = botTodoPendingDeletesAtom(environmentId);
    deps.registry.set(atom, edit(deps.registry.get(atom)));
  };

  const rollback = (
    environmentId: EnvironmentId,
    state: BotTodoDeleteBatchState,
    batch: ReadonlyArray<BotDeletedTodo>,
  ) => {
    const stillBuffered = new Set(state.buffered.map((item) => item.id));
    const revert = new Set(batch.map((item) => item.id));
    updatePending(environmentId, (current) => {
      const next = new Set<string>();
      for (const id of current) {
        if (!revert.has(id) || stillBuffered.has(id)) next.add(id);
      }
      return next;
    });
  };

  const schedule = (environmentId: EnvironmentId, state: BotTodoDeleteBatchState) => {
    if (state.timer !== null) clearTimeout(state.timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- Batches rapid UI to-do deletions outside an Effect runtime.
    state.timer = setTimeout(() => {
      state.timer = null;
      void flush(environmentId);
    }, delayMs);
  };

  const flush = async (environmentId: EnvironmentId): Promise<void> => {
    const state = states.get(environmentId);
    if (state === undefined || state.flushing || state.buffered.length === 0) return;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const batch = state.buffered;
    state.buffered = [];
    state.flushing = true;
    state.flushImmediatelyAfterFlight = false;

    const shell = deps.readShell(state.botRef);
    if (shell === null) {
      rollback(environmentId, state, batch);
      state.onFailure?.(new Error("Bot thread is unavailable."), batch);
      state.flushing = false;
      if (state.buffered.length > 0) {
        if (state.flushImmediatelyAfterFlight) void flush(environmentId);
        else schedule(environmentId, state);
      }
      return;
    }

    let delivered = false;
    const existing = findMergeableBotDeletedTodosRun(deps.readQueuedRuns(state.botRef));
    if (existing !== null) {
      const merged = mergeBotDeletedTodos(existing.items, batch);
      const editResult = await deps.editQueuedRun({
        environmentId,
        input: {
          threadId: shell.id,
          runId: existing.runId,
          text: formatBotDeletedTodos(merged),
        },
      });
      if (editResult._tag === "Success") delivered = true;
    }

    if (!delivered) {
      const startResult = await deps.startTurn({
        environmentId,
        input: botAnswersTurnInput({
          shell,
          messageId: deps.newMessageId(),
          text: formatBotDeletedTodos(batch),
        }),
      });
      if (startResult._tag !== "Success") {
        rollback(environmentId, state, batch);
        if (!isAtomCommandInterrupted(startResult)) {
          state.onFailure?.(squashAtomCommandFailure(startResult), batch);
        }
      }
    }

    state.flushing = false;
    if (state.buffered.length > 0) {
      if (state.flushImmediatelyAfterFlight) {
        await flush(environmentId);
      } else {
        schedule(environmentId, state);
      }
    }
  };

  return {
    enqueue(input: EnqueueBotTodoDeleteInput) {
      if (input.items.length === 0) return;
      const { environmentId } = input.botRef;
      let state = states.get(environmentId);
      if (state === undefined) {
        state = {
          botRef: input.botRef,
          buffered: [],
          timer: null,
          flushing: false,
          flushImmediatelyAfterFlight: false,
          onFailure: null,
        };
        states.set(environmentId, state);
      }
      state.botRef = input.botRef;
      if (input.onFailure !== undefined) state.onFailure = input.onFailure;
      state.buffered = mergeBotDeletedTodos(state.buffered, input.items);
      const bufferedIds = new Set(state.buffered.map((item) => item.id));
      updatePending(environmentId, (current) => {
        const next = new Set<string>();
        for (const id of current) {
          if (
            input.openIdsInFile === undefined ||
            input.openIdsInFile.has(id) ||
            bufferedIds.has(id)
          ) {
            next.add(id);
          }
        }
        for (const item of input.items) next.add(item.id);
        return next;
      });
      if (!state.flushing) schedule(environmentId, state);
    },
    flushNow(environmentId?: EnvironmentId): Promise<void> {
      const targets = environmentId === undefined ? [...states.keys()] : [environmentId];
      const runs: Array<Promise<void>> = [];
      for (const id of targets) {
        const state = states.get(id);
        if (state === undefined) continue;
        if (state.flushing) {
          state.flushImmediatelyAfterFlight = true;
        } else if (state.buffered.length > 0) {
          runs.push(flush(id));
        }
      }
      return Promise.all(runs).then(() => undefined);
    },
    hasPending(environmentId?: EnvironmentId): boolean {
      if (environmentId !== undefined) {
        const state = states.get(environmentId);
        return state !== undefined && (state.buffered.length > 0 || state.flushing);
      }
      return [...states.values()].some((state) => state.buffered.length > 0 || state.flushing);
    },
  };
}

const itemTime = (item: OrchestrationV2TurnItem) =>
  DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);

const isSentMessage = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" &&
  item.status === "completed" &&
  sentMessageFromToolItem(item) !== undefined;

export type BotQuestionMessageStep =
  | { readonly _tag: "found"; readonly item: OrchestrationV2TurnItem }
  | { readonly _tag: "load"; readonly gapSeamItemId?: string }
  | { readonly _tag: "missing" };

type BotHistory = {
  readonly hasMoreHistory: boolean;
  readonly gaps?:
    | ReadonlyArray<{
        readonly seamItemId: string;
        readonly ordinal: number;
        readonly afterOrdinal: number;
      }>
    | undefined;
};

// The bot's hook lets a message ask only within two minutes of adding a question, or when it cites
// the question's number. Only `질문 25` counts as a citation here: the bot writes pull requests as `#25`.
const ASKING_MESSAGE_WINDOW_MS = 2 * 60_000;
const QUESTION_CITATION = /질문\s*#?(\d+)/g;
const citesQuestion = (text: string, question: BotQuestion) =>
  [...text.matchAll(QUESTION_CITATION)].some((match) => match[1] === String(question.id));

/**
 * The bot message a question shows under: the `send_message` call its `messageToolUseId` names, else
 * the first one after it was asked, while it waited, sent within the hook's window or citing it, else
 * the bot's last message before it was asked. History and gaps load before the message is missing.
 */
export function botQuestionMessageStep(input: {
  readonly question: BotQuestion;
  readonly rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
  readonly history: BotHistory;
}): BotQuestionMessageStep {
  const { question, rows } = input;
  const askedAt = Date.parse(question.askedAt);
  const closedAt = question.resolvedAt === null ? Infinity : Date.parse(question.resolvedAt);
  const toolUseId = question.messageToolUseId;
  const named =
    toolUseId == null
      ? undefined
      : rows.find(({ item }) => item.nativeItemRef?.nativeId === toolUseId && isSentMessage(item))
          ?.item;
  const askedIndex = rows.findLastIndex(({ item }) => itemTime(item) <= askedAt);
  const asked = rows[askedIndex]?.item;
  const afterAsked = rows[askedIndex + 1]?.item;
  const reached = !input.history.hasMoreHistory || Number.isNaN(askedAt) || asked !== undefined;
  if (named === undefined && !reached) return { _tag: "load" };
  const gaps = input.history.gaps ?? [];
  // Only a gap that opens right after the last row before the ask can hold an earlier pick.
  const hiding =
    asked === undefined
      ? undefined
      : gaps.find(
          (gap) =>
            gap.afterOrdinal >= asked.ordinal &&
            (afterAsked === undefined || gap.afterOrdinal < afterAsked.ordinal),
        );
  const asking = rows.find(({ item }) => {
    if (item.type !== "dynamic_tool" || !isSentMessage(item)) return false;
    const at = itemTime(item);
    return (
      at >= askedAt &&
      at <= closedAt &&
      (at - askedAt <= ASKING_MESSAGE_WINDOW_MS ||
        citesQuestion(sentMessageFromToolItem(item) ?? "", question))
    );
  })?.item;
  const before = rows.findLast(({ item }) => isSentMessage(item) && itemTime(item) <= askedAt);
  const sent = named ?? (hiding ? undefined : (asking ?? before?.item));
  if (sent === undefined) {
    const gap = hiding ?? gaps[0];
    return gap === undefined
      ? { _tag: "missing" }
      : { _tag: "load", gapSeamItemId: gap.seamItemId };
  }
  const settledId = botReplyAssistantItemIdBySentItemId(rows).get(sent.id);
  return {
    _tag: "found",
    item: rows.find(({ item }) => item.id === settledId)?.item ?? sent,
  };
}

/**
 * The bot's questions by the turn item of the message each one shows under, from the loaded rows
 * only. A question whose message needs more history waits for it, so a week of closed questions does
 * not pile up at the top of the loaded conversation.
 */
export function botQuestionsByMessage(input: {
  readonly questions: ReadonlyArray<BotQuestion>;
  readonly rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
  readonly history: BotHistory;
}): ReadonlyMap<string, ReadonlyArray<BotQuestion>> {
  const byMessage = new Map<string, BotQuestion[]>();
  for (const question of input.questions) {
    const step = botQuestionMessageStep({ question, rows: input.rows, history: input.history });
    if (step._tag !== "found") continue;
    const shown = byMessage.get(step.item.id);
    if (shown === undefined) byMessage.set(step.item.id, [question]);
    else shown.push(question);
  }
  return byMessage;
}

// ponytail: pages one older history page at a time; a question far back stops at this cap.
const MAX_QUESTION_HISTORY_PAGES = 20;

/** Loads the bot's history until the message a question shows under is in it, or null. */
export async function findBotQuestionMessage(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly details: Pick<
    ReturnType<typeof createEnvironmentThreadDetailAtoms>,
    "timelineVisibleTurnItemsAtom" | "historyAtom"
  >;
  readonly loadEarlier: ReturnType<typeof createThreadEnvironmentAtoms>["loadEarlierHistory"];
  readonly thread: ScopedThreadRef;
  readonly question: BotQuestion;
}): Promise<OrchestrationV2TurnItem | null> {
  const { registry, details, thread } = input;
  for (let page = 0; ; page += 1) {
    const step = botQuestionMessageStep({
      question: input.question,
      rows: registry.get(details.timelineVisibleTurnItemsAtom(thread)),
      history: registry.get(details.historyAtom(thread)),
    });
    if (step._tag === "found") return step.item;
    if (step._tag === "missing" || page === MAX_QUESTION_HISTORY_PAGES) return null;
    const result = await runAtomCommand(
      registry,
      input.loadEarlier,
      {
        environmentId: thread.environmentId,
        input: {
          threadId: thread.threadId,
          ...(step.gapSeamItemId === undefined ? {} : { gapSeamItemId: step.gapSeamItemId }),
        },
      },
      { label: "load bot question history", reportFailure: false },
    );
    if (result._tag !== "Success" || result.value._tag !== "loaded") return null;
  }
}

/** The id a conversation row uses for a bot message: its message id, or a sent message's item id. */
export const botMessageSourceId = (item: OrchestrationV2TurnItem): string =>
  item.type === "assistant_message" ? item.messageId : item.id;

/** The bot's work panel shows the agents it started, its questions, its to-do list, or its token usage. */
export const BotWorkTab = Schema.Literals(["coding", "questions", "todos", "tokens"]);
export type BotWorkTab = typeof BotWorkTab.Type;

export const BOT_SETTLED_AGENT_LIMIT = 20;
export const BOT_SETTLED_AGENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type BotAgentGroup = "needsYou" | "running" | "mergeWaiting" | "finished" | "settled";

/** Where an agent's thread is listed, from its row status, pull request, and settlement. */
export function botAgentGroup(input: {
  readonly status: ThreadListStatus;
  readonly openPullRequest: boolean;
  readonly settled?: boolean;
}): BotAgentGroup {
  switch (input.status) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return "needsYou";
    case "preparing":
    case "working":
    case "waiting":
      return "running";
    case "failed":
    case "limited":
      return input.settled ? "settled" : "needsYou";
    case "connecting":
    case "reconnecting":
    case "offline":
      return input.settled ? "settled" : "running";
    case "ready":
      if (input.settled) return "settled";
      return input.openPullRequest ? "mergeWaiting" : "finished";
  }
}

export interface BotThreadAgent {
  readonly status: ThreadListStatus;
  readonly group: BotAgentGroup;
  /** Why the latest run failed, while the thread shows that failure. */
  readonly failure: string | null;
}

/**
 * A launched thread as the work panel lists it: always its latest run's state. Thread lists show a
 * failure the user has seen as ready, and any client showing the thread counts as seeing it, such
 * as the main pane behind the bot pane, so a resumed run's failure there looked finished at once.
 */
export function botThreadAgent(shell: EnvironmentThreadShell): BotThreadAgent {
  const status = resolveThreadListStatus(shell);
  const group = botAgentGroup({
    status,
    openPullRequest:
      resolveThreadCurrentPullRequestLink(shell.pullRequests)?.snapshot?.state === "open",
    settled: shell.settledOverride === "settled",
  });
  return {
    status,
    group,
    failure:
      group === "needsYou" && (status === "failed" || status === "limited")
        ? (shell.runtime?.lastError ?? null)
        : null,
  };
}

export interface BotTaskAgent {
  readonly group: BotAgentGroup;
  /** When the task's thread was settled, or null when unsettled or unrecorded. */
  readonly settledAt: string | null;
}

const EMPTY_REOPENED_REMOTE_TASK_IDS: ReadonlySet<NodeId> = new Set();

/**
 * Completed remote tasks whose target thread on a connected environment is working again without a
 * newer task record. Mirrors the Agents panel's reopened-remote-task check so only the newest task
 * per remote child thread is reopened.
 */
export function collectReopenedRemoteTaskIds(
  tasks: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "completedAt" | "remoteChild">>,
  readRemoteShell: (child: ScopedThreadRef) => EnvironmentThreadShell | null | undefined,
): ReadonlySet<NodeId> {
  const reopened = new Set<NodeId>();
  const seen = new Set<string>();
  for (let index = tasks.length - 1; index >= 0; index -= 1) {
    const task = tasks[index];
    const child = task?.remoteChild;
    if (task === undefined || child === undefined) continue;
    const key = threadKey(child);
    if (seen.has(key)) continue;
    seen.add(key);
    const shell = readRemoteShell(child);
    if (
      task.completedAt !== null &&
      shell?.connectionPhase === "connected" &&
      delegatedChildIsWorking(shell.source)
    ) {
      reopened.add(task.id);
    }
  }
  return reopened.size === 0 ? EMPTY_REOPENED_REMOTE_TASK_IDS : reopened;
}

/**
 * Where a delegated task or provider subagent is listed. A finished task whose local or remote
 * child thread has settled moves to `settled`; one still active or asking the user stays above.
 */
export function botTaskAgent(input: {
  readonly active: boolean;
  readonly asksUser: boolean;
  readonly settledOverride: "settled" | "active" | null | undefined;
  readonly settledAt: string | null | undefined;
}): BotTaskAgent {
  if (input.asksUser) return { group: "needsYou", settledAt: null };
  if (input.active) return { group: "running", settledAt: null };
  if (input.settledOverride === "settled") {
    return { group: "settled", settledAt: input.settledAt ?? null };
  }
  return { group: "finished", settledAt: null };
}

export interface BotSettledPartition<A> {
  /** Settled within the age window, newest settled first, capped at `limit`. */
  readonly visible: ReadonlyArray<A>;
  /** Remaining settled items (beyond `limit` or outside the age window), newest settled first. */
  readonly hidden: ReadonlyArray<A>;
  /** All settled items (`visible` followed by `hidden`), newest settled first. */
  readonly all: ReadonlyArray<A>;
}

/**
 * Splits settled coding agents into the initially shown slice (settled within `maxAgeMs` and at
 * most `limit` items, newest settled first) and the folded remainder behind "Show N more".
 * Items without a valid `settledAt` timestamp never pass the age window and go to `hidden`.
 */
export function partitionBotSettledAgents<
  A extends {
    readonly key: string;
    readonly at: number;
    readonly settledAt: number | null;
  },
>(
  items: ReadonlyArray<A>,
  options: {
    readonly nowMs: number;
    readonly limit?: number;
    readonly maxAgeMs?: number;
  },
): BotSettledPartition<A> {
  const limit = options.limit ?? BOT_SETTLED_AGENT_LIMIT;
  const maxAgeMs = options.maxAgeMs ?? BOT_SETTLED_AGENT_MAX_AGE_MS;
  const cutoffMs = options.nowMs - maxAgeMs;
  const sorted = [...items].sort((left, right) => {
    const leftSettled =
      left.settledAt !== null && Number.isFinite(left.settledAt) ? left.settledAt : null;
    const rightSettled =
      right.settledAt !== null && Number.isFinite(right.settledAt) ? right.settledAt : null;
    if ((leftSettled !== null) !== (rightSettled !== null)) return leftSettled !== null ? -1 : 1;
    const leftTime = leftSettled ?? left.at;
    const rightTime = rightSettled ?? right.at;
    if (rightTime !== leftTime) return rightTime - leftTime;
    if (right.at !== left.at) return right.at - left.at;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  const visible: A[] = [];
  const hidden: A[] = [];
  for (const item of sorted) {
    const withinWindow =
      item.settledAt !== null && Number.isFinite(item.settledAt) && item.settledAt >= cutoffMs;
    if (withinWindow && visible.length < limit) visible.push(item);
    else hidden.push(item);
  }
  return { visible, hidden, all: sorted };
}

/**
 * A thread any paired bot started with `t3_thread_launch`. The launch records no caller on the
 * thread, but it puts the thread in the launching bot's group, on that machine or a linked one.
 * Delegated tasks are left out: subagent records and `isBotRemoteDelegatedThread` list them.
 */
export function isBotLaunchedThread(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "createdBy" | "creationSource" | "group" | "lineage" | "delegatedFrom"
  >,
  botGroupIds: ReadonlySet<string>,
): boolean {
  return (
    thread.group != null &&
    botGroupIds.has(thread.group.id) &&
    thread.createdBy === "agent" &&
    thread.creationSource === "mcp" &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.delegatedFrom == null
  );
}

/**
 * A thread on any connected machine that one of the paired bots started with `delegate_task`.
 * Lets the Coding tab surface a peer bot's remote delegations without subscribing to the peer
 * bot's full transcript stream.
 */
export function isBotRemoteDelegatedThread(
  thread: Pick<OrchestrationV2ThreadShell, "delegatedFrom">,
  pairedBotKeys: ReadonlySet<string>,
): boolean {
  const from = thread.delegatedFrom;
  return from != null && pairedBotKeys.has(threadKey(from));
}

export interface OfflineSyncedAgentEntry {
  readonly agent: BotSyncedCodingAgent;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceMachineLabel: string | null;
  readonly capturedAt: string;
}

/**
 * Picks read-only coding agents from cached BotSync peer snapshots whenever their host machine
 * is offline and the client has no live row for them yet, keeping newest snapshots first.
 */
export function selectOfflineSyncedAgents(input: {
  readonly snapshots: ReadonlyArray<BotPeerWorkSnapshot>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly liveThreadKeys: ReadonlySet<string>;
  readonly liveSubagentIds: ReadonlySet<string>;
}): ReadonlyArray<OfflineSyncedAgentEntry> {
  const ordered = [...input.snapshots].sort((left, right) =>
    right.capturedAt.localeCompare(left.capturedAt),
  );
  const seen = new Set<string>();
  const result: OfflineSyncedAgentEntry[] = [];
  for (const snapshot of ordered) {
    const sourceOnline = input.connectedEnvironmentIds.has(snapshot.sourceEnvironmentId);
    for (const agent of snapshot.agents) {
      const hostOnline = input.connectedEnvironmentIds.has(agent.environmentId);
      if (sourceOnline && hostOnline) continue;
      const targetThreadKey =
        agent.threadId !== null
          ? threadKey({ environmentId: agent.environmentId, threadId: agent.threadId })
          : null;
      if (targetThreadKey !== null && input.liveThreadKeys.has(targetThreadKey)) continue;
      if (agent.subagentId !== null && input.liveSubagentIds.has(agent.subagentId)) continue;
      const dedupeKey = targetThreadKey ?? agent.key;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      result.push({
        agent,
        sourceEnvironmentId: snapshot.sourceEnvironmentId,
        sourceMachineLabel: snapshot.sourceMachineLabel,
        capturedAt: snapshot.capturedAt,
      });
    }
  }
  return result;
}

export const BOT_CODING_UNGROUPED_REPO_KEY = "__ungrouped";

export type BotCodingRepoProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
>;

export interface BotCodingRepoGroup<A, P extends BotCodingRepoProject = EnvironmentProject> {
  /** Stable repo key across environments (`repositoryIdentity` canonical key when available). */
  readonly key: string;
  /** Repository display name, or null for tasks/threads with no repository. */
  readonly name: string | null;
  /** Representative checkout for favicon lookup, or null when ungrouped. */
  readonly project: P | null;
  /** Additional checkouts in the same repository group for favicon fallbacks. */
  readonly fallbackProjects: ReadonlyArray<P>;
  /** Distinct non-empty machine labels across items in this group, newest-item order first. */
  readonly machines: ReadonlyArray<string>;
  /** True when items in this group run on more than one distinct machine. */
  readonly hasMultipleMachines: boolean;
  /** Items in this group, preserving input order. */
  readonly items: ReadonlyArray<A>;
  /** Most recent `at` timestamp among items in this group. */
  readonly latestAt: number;
}

function botCodingRepoKeyOf(
  project: BotCodingRepoProject | null,
  fallbackRepoName: string | null,
): string {
  if (project !== null && project.isScratch !== true) {
    const canonical =
      project.repositoryIdentity != null
        ? repositoryGroupingKeyOf(project.repositoryIdentity)
        : null;
    if (canonical && !canonical.includes("\0")) return `repo:${canonical}`;
    return `project:${project.environmentId}:${project.id}`;
  }
  const trimmedFallback = fallbackRepoName?.trim() ?? "";
  if (trimmedFallback.length > 0) return `offline-repo:${trimmedFallback.toLowerCase()}`;
  return BOT_CODING_UNGROUPED_REPO_KEY;
}

function botCodingRepoNameOf(
  projects: ReadonlyArray<BotCodingRepoProject>,
  fallbackRepoName: string | null,
): string | null {
  if (projects.length === 0) {
    const trimmed = fallbackRepoName?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  const titles = new Set<string>();
  for (const project of projects) {
    const trimmed = project.title.trim();
    if (trimmed.length > 0) titles.add(trimmed);
  }
  if (titles.size === 1) return [...titles][0]!;
  for (const project of projects) {
    const identity = project.repositoryIdentity;
    if (identity == null) continue;
    const shortName = identity.name?.trim() ?? "";
    if (shortName.length > 0) return shortName;
    const displayName = repositoryGroupingDisplayNameOf(identity)?.trim();
    if (displayName) return displayName;
  }
  return [...titles][0] ?? null;
}

/**
 * Groups coding agents within a section by repository, merging checkouts of the same repository
 * across machines via `repositoryIdentity`. Single-item repositories keep their own group; tasks
 * or scratch threads with no repository gather under `BOT_CODING_UNGROUPED_REPO_KEY`.
 */
export function groupBotAgentsByRepository<
  A extends { readonly key: string; readonly at: number },
  P extends BotCodingRepoProject = EnvironmentProject,
>(
  items: ReadonlyArray<A>,
  describe: (item: A) => {
    readonly project: P | null;
    readonly machine: string | null;
    readonly fallbackRepoName?: string | null;
  },
): ReadonlyArray<BotCodingRepoGroup<A, P>> {
  const buckets = new Map<
    string,
    {
      readonly items: A[];
      readonly projects: P[];
      readonly projectKeys: Set<string>;
      readonly machines: string[];
      readonly machineSet: Set<string>;
      fallbackRepoName: string | null;
      latestAt: number;
    }
  >();

  for (const item of items) {
    const { project, machine, fallbackRepoName = null } = describe(item);
    const key = botCodingRepoKeyOf(project, fallbackRepoName);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        items: [],
        projects: [],
        projectKeys: new Set(),
        machines: [],
        machineSet: new Set(),
        fallbackRepoName: null,
        latestAt: item.at,
      };
      buckets.set(key, bucket);
    }
    bucket.items.push(item);
    if (item.at > bucket.latestAt) bucket.latestAt = item.at;
    if (key !== BOT_CODING_UNGROUPED_REPO_KEY && project !== null) {
      const checkoutKey = `${project.environmentId}:${project.id}`;
      if (!bucket.projectKeys.has(checkoutKey)) {
        bucket.projectKeys.add(checkoutKey);
        bucket.projects.push(project);
      }
    }
    if (bucket.fallbackRepoName === null && fallbackRepoName) {
      bucket.fallbackRepoName = fallbackRepoName;
    }
    const trimmedMachine = machine?.trim() ?? "";
    if (trimmedMachine.length > 0 && !bucket.machineSet.has(trimmedMachine)) {
      bucket.machineSet.add(trimmedMachine);
      bucket.machines.push(trimmedMachine);
    }
  }

  return Array.from(buckets, ([key, bucket]): BotCodingRepoGroup<A, P> => ({
    key,
    name:
      key === BOT_CODING_UNGROUPED_REPO_KEY
        ? null
        : botCodingRepoNameOf(bucket.projects, bucket.fallbackRepoName),
    project: bucket.projects[0] ?? null,
    fallbackProjects: bucket.projects.slice(1),
    machines: bucket.machines,
    hasMultipleMachines: bucket.machines.length > 1,
    items: bucket.items,
    latestAt: bucket.latestAt,
  })).sort((left, right) => {
    if (right.latestAt !== left.latestAt) return right.latestAt - left.latestAt;
    if (left.key === BOT_CODING_UNGROUPED_REPO_KEY) return 1;
    if (right.key === BOT_CODING_UNGROUPED_REPO_KEY) return -1;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
}

/** The collapsed repo-node keys after toggling one node, pruning keys no longer shown. */
export function toggleCollapsedBotCodingRepo(
  collapsed: ReadonlySet<string>,
  key: string,
  presentKeys: ReadonlySet<string>,
): ReadonlyArray<string> {
  const next = [...collapsed].filter((existing) => existing !== key && presentKeys.has(existing));
  return collapsed.has(key) ? next : [...next, key];
}
