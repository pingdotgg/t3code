import {
  spaceAgentReviewRejectAll,
  type SpaceAgentReviewItem,
  type SpaceAgentReviewState,
  type SpaceAgentRun,
} from "@t2code/client-runtime/spaces";
import { spaceBlocksToMarkdown } from "@t2code/client-runtime/spaces-markdown";
import type {
  SpaceBlock,
  SpaceBlockId,
  SpacePageRevisionDiffResult,
  SpaceRevisionBlockChange,
} from "@t2code/contracts/spaces";

type ReviewFeatures = {
  readonly agentReview?: true | undefined;
  readonly pageHistory?: true | undefined;
  readonly revisionActors?: true | undefined;
};

/**
 * The activity button: all three flags and an agent run to review. A finished review stays
 * reachable as "again" so a reject can still be undone.
 */
export function reviewButton(input: {
  readonly features: ReviewFeatures | undefined;
  readonly run: SpaceAgentRun | null;
  /** null until this device's memory is read. */
  readonly state: SpaceAgentReviewState | null;
}): "review" | "again" | null {
  const { features } = input;
  if (
    features?.agentReview !== true ||
    features.pageHistory !== true ||
    features.revisionActors !== true ||
    input.run === null ||
    input.state === null
  )
    return null;
  return input.state.done ? "again" : "review";
}

/** Reject writes the page, so it needs Operate access and no unsaved local edits of this page. */
export function rejectAvailability(input: {
  readonly canOperate: boolean;
  readonly dirty: boolean;
  readonly pending: boolean;
}): "ready" | "forbidden" | "save_first" {
  if (!input.canOperate) return "forbidden";
  return input.dirty || input.pending ? "save_first" : "ready";
}

export interface ReviewRow {
  readonly item: SpaceAgentReviewItem;
  readonly kind: SpaceRevisionBlockChange["change"];
  readonly keep: boolean;
  readonly reject: boolean;
  /** Which memory the undo action takes back: a local keep or a saved reject. */
  readonly undo: "keep" | "reject" | null;
}

export function reviewRows(
  items: readonly SpaceAgentReviewItem[],
  canReject: boolean,
): readonly ReviewRow[] {
  return items.map((item) => ({
    item,
    kind: item.change.change,
    keep: item.state === "pending",
    reject: item.state === "pending" && canReject,
    undo:
      item.state === "kept"
        ? "keep"
        : item.state === "rejected" && canReject && item.rejectedAt !== null
          ? "reject"
          : null,
  }));
}

/** The block's text in full, as Markdown. */
export const reviewBlockMarkdown = (block: SpaceBlock | null): string =>
  block === null ? "" : spaceBlocksToMarkdown([block]).trim();

interface RestoreKeys {
  readonly revision: number;
  readonly throughRevision: number;
  readonly blockIds?: readonly SpaceBlockId[];
}

/** Brings back the content before the run for these blocks, leaving later edits alone. */
export function rejectKeys(
  run: Pick<SpaceAgentRun, "first" | "last">,
  blockIds: readonly SpaceBlockId[] | undefined,
): RestoreKeys {
  return {
    revision: run.first - 1,
    throughRevision: run.last,
    ...(blockIds === undefined ? {} : { blockIds }),
  };
}

/** Takes back the reject saved at `revision`, which holds nothing else. */
export const undoRejectKeys = (revision: number): RestoreKeys => ({
  revision: revision - 1,
  throughRevision: revision,
});

/** Reject all: null when the run cannot be rejected in one save. */
export function rejectAllKeys(
  run: Pick<SpaceAgentRun, "first" | "last">,
  items: readonly SpaceAgentReviewItem[],
  diff: SpacePageRevisionDiffResult,
): { keys: RestoreKeys; ids: readonly SpaceBlockId[] } | null {
  const all = spaceAgentReviewRejectAll(items, diff);
  if (all === null) return null;
  return {
    keys: rejectKeys(run, all.blockIds),
    ids: items.filter((item) => item.state === "pending").map((item) => item.change.blockId),
  };
}
