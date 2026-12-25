import { NonNegativeInt } from "@t2code/contracts/baseSchemas";
import {
  SPACE_AGENT_REVIEW_MAX_BLOCKS,
  SpaceBlockId,
  SpaceCursorStaleError,
  SpaceLimitExceededError,
  SpaceValidationError,
  clipUtf16,
  spaceTableText,
  type SpaceActor,
  type SpaceBlock,
  type SpacePageRevisionDiffResult,
  type SpacePageRevisionsResult,
  type SpaceRevisionBlockChange,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { errorI18nMessage, resolveMarkedText, type Marked } from "../errors/translatable.ts";
import { isKnownSpaceBlock, isSpaceBookmarkBlock, isSpaceTableBlock } from "./values.ts";

const REVIEW_TEXT_MAX = 200;
const MEMORY_MAX = 200;

type AgentActor = Extract<SpaceActor, { readonly kind: "agent" }>;

/** Consecutive saves by one agent session that ended the page's recent history. */
export interface SpaceAgentRun {
  readonly key: string;
  readonly actor: AgentActor;
  /** Oldest and newest revision of the run. */
  readonly first: number;
  readonly last: number;
  /** False when the run may have started before the oldest retained revision. */
  readonly complete: boolean;
  readonly current: number;
}

/**
 * The newest run of agent saves that is still connected to the current revision. User saves after
 * it do not end it; a gap in retained revisions or another actor before it does. A run that only
 * changed the title or icon holds no block to review, so it is none.
 */
export function spaceAgentRun(result: SpacePageRevisionsResult): SpaceAgentRun | null {
  const { entries } = result;
  let prefix = 0;
  while (prefix < entries.length && entries[prefix]?.revision === result.revision - prefix)
    prefix += 1;
  let newest = -1;
  for (let index = 0; index < prefix; index += 1) {
    const actor = entries[index]?.actor;
    if (actor?.kind === "agent" && !actor.sync) {
      newest = index;
      break;
    }
  }
  const head = entries[newest];
  if (head === undefined || head.actor?.kind !== "agent") return null;
  const actor = head.actor;
  let oldest = newest;
  while (oldest + 1 < prefix) {
    const next = entries[oldest + 1]?.actor;
    if (next?.kind !== "agent" || next.sync || next.threadId !== actor.threadId) break;
    oldest += 1;
  }
  if (!entries.slice(newest, oldest + 1).some((saved) => saved.blockCount > 0)) return null;
  const first = entries[oldest]?.revision ?? head.revision;
  return {
    key: `${actor.threadId ?? ""}:${first}:${head.revision}`,
    actor,
    first,
    last: head.revision,
    complete: first <= 1 || entries[oldest + 1]?.revision === first - 1,
    current: result.revision,
  };
}

export const SpaceAgentReviewState = Schema.Struct({
  run: Schema.String,
  kept: Schema.Array(SpaceBlockId),
  rejected: Schema.Array(
    Schema.Struct({ revision: NonNegativeInt, blockIds: Schema.Array(SpaceBlockId) }),
  ),
  done: Schema.Boolean,
});
export type SpaceAgentReviewState = typeof SpaceAgentReviewState.Type;

/** What this device decided about each page's latest agent run, by `spaceAgentReviewKey`. */
export const SpaceAgentReviewMemory = Schema.Record(Schema.String, SpaceAgentReviewState);
export type SpaceAgentReviewMemory = typeof SpaceAgentReviewMemory.Type;

export const spaceAgentReviewKey = (environmentId: string, pageId: string) =>
  JSON.stringify([environmentId, pageId]);

/** The stored state for this run; a different run starts over because everything needs review again. */
export function spaceAgentReviewStateFor(
  memory: SpaceAgentReviewMemory | undefined,
  key: string,
  run: Pick<SpaceAgentRun, "key">,
): SpaceAgentReviewState {
  const stored = memory?.[key];
  return stored !== undefined && stored.run === run.key
    ? stored
    : { run: run.key, kept: [], rejected: [], done: false };
}

/** `memory` with `key` set and newest; only the `max` most recently set keys stay. */
export function withSpaceAgentReviewState(
  memory: SpaceAgentReviewMemory,
  key: string,
  state: SpaceAgentReviewState,
  max = MEMORY_MAX,
): SpaceAgentReviewMemory {
  const next = Object.entries(memory).filter(([existing]) => existing !== key);
  next.push([key, state]);
  return Object.fromEntries(next.slice(Math.max(0, next.length - max)));
}

export function keepSpaceAgentChanges(
  state: SpaceAgentReviewState,
  ids: readonly SpaceBlockId[],
): SpaceAgentReviewState {
  return { ...state, kept: [...new Set([...state.kept, ...ids])] };
}

export function unkeepSpaceAgentChange(
  state: SpaceAgentReviewState,
  id: SpaceBlockId,
): SpaceAgentReviewState {
  return { ...state, kept: state.kept.filter((kept) => kept !== id) };
}

/** Records that the save at `revision` rejected `ids`. */
export function rejectedSpaceAgentChanges(
  state: SpaceAgentReviewState,
  revision: number,
  ids: readonly SpaceBlockId[],
): SpaceAgentReviewState {
  return { ...state, rejected: [...state.rejected, { revision, blockIds: [...new Set(ids)] }] };
}

/** Forgets the rejection saved at `revision`, after it was undone. */
export function unrejectSpaceAgentChanges(
  state: SpaceAgentReviewState,
  revision: number,
): SpaceAgentReviewState {
  return { ...state, rejected: state.rejected.filter((record) => record.revision !== revision) };
}

export type SpaceAgentReviewItemState = "pending" | "kept" | "rejected" | "edited_since" | "moved";

export interface SpaceAgentReviewItem {
  readonly change: SpaceRevisionBlockChange;
  readonly state: SpaceAgentReviewItemState;
  /** The revision whose save rejected this block. */
  readonly rejectedAt: number | null;
  /** What a reject of this item sends: itself and the pending changes inside it. */
  readonly rejectIds: readonly SpaceBlockId[];
  readonly before: string;
  readonly after: string;
}

/** Plain text of a block for a list row, at most 200 UTF-16 units. */
export function spaceBlockReviewText(block: SpaceBlock | null): string {
  if (block === null) return "";
  const runsText = (runs: readonly { readonly text: string }[]) =>
    runs.map((run) => run.text).join("");
  let text = "";
  if (isSpaceTableBlock(block)) {
    const row = block.content.rows[0];
    text = row === undefined ? "" : spaceTableText({ ...block.content, rows: [row] });
  } else if (isSpaceBookmarkBlock(block)) text = block.content.title ?? block.content.url;
  else if (isKnownSpaceBlock(block)) {
    const { content } = block;
    if ("runs" in content) text = runsText(content.runs);
    else if ("text" in content) text = content.text;
    else if ("caption" in content) text = runsText(content.caption ?? []);
  }
  return clipUtf16(text.trim(), REVIEW_TEXT_MAX);
}

const parentsOf = (change: SpaceRevisionBlockChange): SpaceBlockId[] => {
  const parents: SpaceBlockId[] = [];
  if (change.before?.parentId != null) parents.push(change.before.parentId);
  if (change.after?.parentId != null && change.after.parentId !== change.before?.parentId)
    parents.push(change.after.parentId);
  return parents;
};

const sameBlock = (left: SpaceBlock | null, right: SpaceBlock | null) =>
  left === right ||
  (left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right));

/**
 * One row per change of the run. `later` is the comparison from the run's last save to now: a block
 * listed there was edited afterwards, unless it is back to what the agent left.
 */
export function spaceAgentReviewItems(input: {
  readonly diff: SpacePageRevisionDiffResult;
  readonly later: SpacePageRevisionDiffResult | null;
  readonly state: SpaceAgentReviewState;
}): readonly SpaceAgentReviewItem[] {
  if (input.diff.status !== "ready") return [];
  const { changes } = input.diff;
  const kept = new Set(input.state.kept);
  const rejected = new Map<SpaceBlockId, number>();
  for (const record of input.state.rejected)
    for (const id of record.blockIds) rejected.set(id, record.revision);
  const edited = new Map<SpaceBlockId, SpaceRevisionBlockChange>();
  if (input.later?.status === "ready")
    for (const change of input.later.changes) edited.set(change.blockId, change);
  const stateOf = (change: SpaceRevisionBlockChange): SpaceAgentReviewItemState => {
    if (change.change === "moved") return "moved";
    if (rejected.has(change.blockId)) return "rejected";
    if (kept.has(change.blockId)) return "kept";
    const after = edited.get(change.blockId);
    return after !== undefined && !sameBlock(after.after, change.after)
      ? "edited_since"
      : "pending";
  };
  const states = changes.map(stateOf);
  const pending = new Map<SpaceBlockId, SpaceRevisionBlockChange>();
  changes.forEach((change, index) => {
    if (states[index] === "pending") pending.set(change.blockId, change);
  });
  const byId = new Map(changes.map((change) => [change.blockId, change]));
  const within = (change: SpaceRevisionBlockChange, ancestor: SpaceBlockId) => {
    const seen = new Set<SpaceBlockId>();
    const queue = parentsOf(change);
    for (let parent = queue.pop(); parent !== undefined; parent = queue.pop()) {
      if (parent === ancestor) return true;
      if (seen.has(parent)) continue;
      seen.add(parent);
      const next = byId.get(parent);
      if (next !== undefined) queue.push(...parentsOf(next));
    }
    return false;
  };
  return changes.map((change, index) => {
    const state = states[index] ?? "pending";
    const rejectIds =
      state === "pending"
        ? [
            change.blockId,
            ...[...pending.values()]
              .filter((other) => other.blockId !== change.blockId && within(other, change.blockId))
              .map((other) => other.blockId),
          ].slice(0, SPACE_AGENT_REVIEW_MAX_BLOCKS)
        : [];
    return {
      change,
      state,
      rejectedAt: rejected.get(change.blockId) ?? null,
      rejectIds,
      before: spaceBlockReviewText(change.before),
      after: spaceBlockReviewText(change.after),
    };
  });
}

export function spaceAgentReviewPending(items: readonly SpaceAgentReviewItem[]): number {
  return items.filter((item) => item.state === "pending").length;
}

/**
 * `done` once nothing is pending; cleared when something is again, for example after an undo.
 * No items (an unavailable comparison) leaves it unchanged.
 */
export function finishSpaceAgentReview(
  state: SpaceAgentReviewState,
  items: readonly SpaceAgentReviewItem[],
): SpaceAgentReviewState {
  if (items.length === 0) return state;
  const done = spaceAgentReviewPending(items) === 0;
  return state.done === done ? state : { ...state, done };
}

/**
 * The restore keys that reject everything still pending: every id, none (the server then rejects
 * the whole run and skips what changed later), or null when it cannot be done in one save.
 */
export function spaceAgentReviewRejectAll(
  items: readonly SpaceAgentReviewItem[],
  diff: SpacePageRevisionDiffResult,
): { readonly blockIds?: readonly SpaceBlockId[] } | null {
  if (diff.status !== "ready") return null;
  const pending = items.filter((item) => item.state === "pending");
  if (pending.length === 0) return null;
  const untouched = items.every((item) => item.state === "pending" || item.state === "moved");
  if (untouched && (diff.truncated || pending.length > SPACE_AGENT_REVIEW_MAX_BLOCKS)) return {};
  if (pending.length <= SPACE_AGENT_REVIEW_MAX_BLOCKS)
    return { blockIds: pending.map((item) => item.change.blockId) };
  return null;
}

const isStale = Schema.is(SpaceCursorStaleError);
const isLimit = Schema.is(SpaceLimitExceededError);
const isValidation = Schema.is(SpaceValidationError);

/** Copy for a failed comparison or reject. */
export function spaceAgentReviewErrorMessage(error: unknown): Marked {
  if (isStale(error)) return msg("The page changed. Review the changes again.");
  if (isLimit(error) && (error.limit === "maxMutationNodes" || error.limit === "maxMutationBytes"))
    return msg("Too many blocks to change at once. Use Version history instead.");
  if (isValidation(error)) {
    if (error.reason === "invalid_recovery_state")
      return msg("This change is no longer kept in version history.");
    if (error.reason === "trashed") return msg("Restore the page from Trash first.");
  }
  const marked = errorI18nMessage(error);
  if (marked !== undefined)
    return marked.length === 1 && marked[0] !== undefined ? marked[0] : resolveMarkedText(marked);
  return msg("Couldn't change the page. Try again.");
}
