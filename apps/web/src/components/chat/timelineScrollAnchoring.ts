import type { RunFolds } from "@t3tools/client-runtime/work-log/run-folds";
import type { MessageId, RunId } from "@t3tools/contracts";

export interface TimelineRunObservation {
  readonly threadKey: string | null;
  readonly hydrated: boolean;
  readonly runId: RunId | null;
}

export function observeTimelineRun(
  previous: TimelineRunObservation | null,
  input: TimelineRunObservation & {
    readonly queued: boolean;
    readonly messageId: MessageId | null;
  },
): { observation: TimelineRunObservation; anchorMessageId: MessageId | null } {
  const observation = {
    threadKey: input.threadKey,
    hydrated: input.hydrated,
    runId: input.queued ? null : input.runId,
  };
  if (previous?.threadKey !== input.threadKey || !previous.hydrated) {
    return { observation, anchorMessageId: null };
  }
  if (
    !input.hydrated ||
    input.runId === null ||
    input.queued ||
    previous.runId === input.runId ||
    input.messageId === null
  ) {
    return { observation: previous, anchorMessageId: null };
  }
  return { observation, anchorMessageId: input.messageId };
}
import type { RunAttemptId } from "@t3tools/contracts";

// Match the titlebar fade inset so draft promotion preserves the first row's position.
export const CHAT_TIMELINE_ANCHOR_OFFSET = 24;

export type TimelineScrollMode = "following-end" | "anchoring-new-turn" | "free-scrolling";

interface TimelineListMeasurementState {
  readonly data: readonly unknown[];
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}

function getRowBottom(state: TimelineListMeasurementState, index: number): number | null {
  const top = state.positionAtIndex(index);
  const height = state.sizeAtIndex(index);
  if (
    typeof top !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(top) ||
    !Number.isFinite(height)
  ) {
    return null;
  }

  return top + Math.max(1, height);
}

/**
 * The list's own content length includes the composer inset spacer, so this
 * measures from the last row instead. Unknown row positions or an unmeasured
 * viewport counts as fitting.
 */
export function timelineContentOverflowsViewport(
  state: TimelineListMeasurementState | undefined,
  input: { readonly composerInset: number; readonly anchorOffset: number },
): boolean {
  if (!state || !state.data || state.data.length === 0) {
    return false;
  }
  const scrollLength = state.scrollLength;
  if (typeof scrollLength !== "number" || !Number.isFinite(scrollLength) || scrollLength <= 0) {
    return false;
  }
  const lastIndex = state.data.length - 1;
  // Overflow can use an unmeasured tail's lower bound.
  const lastTop = state.positionAtIndex(lastIndex);
  const lastBottom =
    getRowBottom(state, lastIndex) ??
    (typeof lastTop === "number" && Number.isFinite(lastTop) ? lastTop + 1 : null);
  if (lastBottom === null) {
    return false;
  }
  const visibleScrollLength = Math.max(0, scrollLength - input.composerInset - input.anchorOffset);
  return lastBottom > visibleScrollLength;
}

export interface TimelineMessageAnchor {
  readonly role: string;
  readonly createdAt: string;
  readonly offsetWithinRow: number;
}

type AnchorRow =
  | { readonly kind: "message"; readonly createdAt: string; readonly message: { role: string } }
  | { readonly kind: string; readonly createdAt?: unknown };

const isMessageRow = (row: AnchorRow): row is Extract<AnchorRow, { kind: "message" }> =>
  row.kind === "message";

export function timelineMessageAnchor(
  rows: ReadonlyArray<AnchorRow>,
  index: number,
  offsetWithinRow: number,
): TimelineMessageAnchor | undefined {
  for (let at = index; at < rows.length; at += 1) {
    const row = rows[at]!;
    if (!isMessageRow(row)) continue;
    return {
      role: row.message.role,
      createdAt: row.createdAt,
      offsetWithinRow: at === index ? offsetWithinRow : 0,
    };
  }
  return undefined;
}

/** The row of the same message in a thread that kept neither its ids nor its exact times. */
export function findTimelineMessageAnchor(
  rows: ReadonlyArray<AnchorRow>,
  anchor: TimelineMessageAnchor,
): number {
  const wanted = Date.parse(anchor.createdAt);
  let nearest = -1;
  let distance = Number.POSITIVE_INFINITY;
  for (const [index, row] of rows.entries()) {
    if (!isMessageRow(row) || row.message.role !== anchor.role) continue;
    const away = Math.abs(Date.parse(row.createdAt) - wanted);
    if (away >= distance) continue;
    nearest = index;
    distance = away;
  }
  return nearest;
}

export interface RememberedTimelinePosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
  readonly atEnd: boolean;
  /**
   * The message at the position, or the next one below. A thread that moved to another machine
   * keeps its messages under new ids and leaves the work between them behind.
   */
  readonly message?: TimelineMessageAnchor | undefined;
  readonly disclosures?: {
    readonly runs: RunFolds;
    readonly workGroups: ReadonlySet<string>;
    readonly attempts: ReadonlySet<RunAttemptId>;
    readonly workGroupState: {
      scrollPositions: Map<string, { readonly entryId: string; readonly offset: number }>;
      expandedEntries: Set<string>;
    };
  };
}

const rememberedTimelinePositions = new Map<string, RememberedTimelinePosition>();
const positionKeyListeners = new Set<() => void>();

/** The threads with a remembered position; `listener` runs when that set changes. */
export function subscribeTimelinePositionKeys(listener: () => void): () => void {
  positionKeyListeners.add(listener);
  return () => {
    positionKeyListeners.delete(listener);
  };
}

export const timelinePositionKeys = (): Iterable<string> => rememberedTimelinePositions.keys();

export function readTimelinePosition(threadKey: string) {
  return rememberedTimelinePositions.get(threadKey);
}

export function rememberTimelinePosition(
  threadKey: string,
  position: RememberedTimelinePosition,
  liveFollowEnabled: boolean,
) {
  const known = rememberedTimelinePositions.delete(threadKey);
  rememberedTimelinePositions.set(threadKey, {
    ...position,
    atEnd: liveFollowEnabled || position.atEnd,
  });
  if (rememberedTimelinePositions.size > 100) {
    const oldest = rememberedTimelinePositions.keys().next().value;
    if (oldest !== undefined) rememberedTimelinePositions.delete(oldest);
  }
  if (!known) for (const listener of positionKeyListeners) listener();
}

/** Takes the reading position along when a thread continues under `toKey`. */
export function moveTimelinePosition(fromKey: string, toKey: string): void {
  const position = rememberedTimelinePositions.get(fromKey);
  if (!position) return;
  rememberedTimelinePositions.delete(fromKey);
  if (rememberedTimelinePositions.has(toKey)) return;
  const { disclosures: _disclosures, ...kept } = position;
  rememberTimelinePosition(toKey, kept, false);
}
