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

export function shouldShowResponseStartJump(params: {
  readonly rowIndex: number;
  readonly rowPosition: number | undefined;
  readonly scroll: number;
  readonly scrollLength: number;
  readonly contentLength: number;
  readonly headerSize: number;
  readonly paddingTop: number;
  readonly topInset: number;
  readonly isAtStart: boolean;
  readonly isAtEnd: boolean;
}): boolean {
  // Hidden inside a collapsed run fold: show so tapping unfolds and lands on it.
  if (params.rowIndex < 0) return true;
  if (params.scrollLength <= 0) return false;
  if (params.isAtStart && params.isAtEnd && params.contentLength <= params.scrollLength + 1) {
    return false;
  }
  if (params.rowPosition === undefined) return false;
  const rowTop = params.paddingTop + params.headerSize + params.rowPosition;
  const visibleTop = params.scroll + params.topInset;
  return rowTop < visibleTop - 8;
}
