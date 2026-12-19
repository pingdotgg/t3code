import type { LegendListRef } from "@legendapp/list/react-native";

export interface ThreadWorkGroupScrollPosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
}

export function resolveThreadWorkGroupInitialScroll(
  rows: ReadonlyArray<{ readonly id: string }>,
  position: ThreadWorkGroupScrollPosition | undefined,
) {
  const index = position ? rows.findIndex((row) => row.id === position.rowId) : -1;
  return index >= 0 && position ? { index, viewOffset: -position.offsetWithinRow } : undefined;
}

export function resolveThreadFeedSubmissionAnchor<AnchorId>(input: {
  readonly currentAnchorMessageId: AnchorId | null;
  readonly submittedMessageId: AnchorId;
  readonly hasStartedTurn: boolean;
  readonly hasUserMessage: boolean;
  readonly queuedMessageCount: number;
  readonly deliveryDeferred: boolean;
}): AnchorId | null {
  // Keeping the first message's anchor holds a short thread in place; a follow-up never anchors.
  if (input.currentAnchorMessageId !== null) {
    return input.currentAnchorMessageId;
  }

  if (input.deliveryDeferred || input.hasStartedTurn || input.hasUserMessage) {
    return null;
  }

  return input.queuedMessageCount > 0 ? null : input.submittedMessageId;
}

export interface ThreadFeedReflowAnchor {
  readonly key: string;
  /** How far into the row the reading line falls, as a fraction of its height. */
  readonly ratio: number;
  readonly size: number;
}

/** The visible row under the reading line (in item positions) and the line's place in it. */
export function resolveThreadFeedReflowAnchor(
  rows: ReadonlyArray<{ readonly id: string }>,
  state: Pick<
    ReturnType<LegendListRef["getState"]>,
    "start" | "end" | "positionAtIndex" | "sizeAtIndex"
  >,
  readingLine: number,
): ThreadFeedReflowAnchor | undefined {
  for (let index = state.start; index <= state.end; index++) {
    const row = rows[index];
    const position = state.positionAtIndex(index);
    const size = state.sizeAtIndex(index);
    if (!row || position === undefined || !size) continue;
    if (readingLine >= position && readingLine < position + size) {
      return { key: row.id, ratio: (readingLine - position) / size, size };
    }
  }
  return undefined;
}

/**
 * Where a reader left a feed: its first visible row, how far the viewport's top is into it, and
 * the row the feed ended with then.
 */
export interface ThreadFeedPosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly endRowId: string;
}

export function isThreadFeedPosition(value: unknown): value is ThreadFeedPosition {
  return (
    typeof value === "object" &&
    value !== null &&
    "rowId" in value &&
    typeof value.rowId === "string" &&
    value.rowId.length > 0 &&
    "offsetWithinRow" in value &&
    typeof value.offsetWithinRow === "number" &&
    Number.isFinite(value.offsetWithinRow) &&
    "endRowId" in value &&
    typeof value.endRowId === "string"
  );
}

/**
 * The position to remember for a feed: null at the end, where it reopens following new messages,
 * and undefined while the list has no row to name, which keeps what was remembered.
 */
export function resolveThreadFeedPosition(
  state: Pick<ReturnType<LegendListRef["getState"]>, "isAtEnd" | "isFollowingEnd"> & {
    readonly data: ReadonlyArray<{ readonly id: string }>;
  },
  anchor: ReturnType<LegendListRef["anchorVisibleContent"]>,
): ThreadFeedPosition | null | undefined {
  if (state.isAtEnd || state.isFollowingEnd) return null;
  const endRowId = state.data.at(-1)?.id;
  return anchor && endRowId !== undefined
    ? { rowId: anchor.key, offsetWithinRow: Math.round(anchor.offset), endRowId }
    : undefined;
}

/**
 * Whether a feed can reopen at the position. Rows that arrived after it was left, such as a reply
 * a notification announces, open the feed at its end instead, and so does a row that is no longer
 * in the loaded history.
 */
export function threadFeedPositionHolds(
  rows: ReadonlyArray<{ readonly id: string }>,
  position: ThreadFeedPosition,
): boolean {
  return rows.at(-1)?.id === position.endRowId && rows.some((row) => row.id === position.rowId);
}
