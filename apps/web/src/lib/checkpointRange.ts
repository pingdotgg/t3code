interface RangeTurn {
  readonly runId: string;
  readonly checkpointTurnCount: number;
}

/**
 * The checkpoint range a turn diff covers. Without a usable `fromRunId` it is the turn alone;
 * with one it runs from before that earlier turn through the selected turn.
 */
export function resolveCheckpointRange(
  selected: RangeTurn,
  turns: ReadonlyArray<RangeTurn>,
  fromRunId: string | undefined,
): { fromTurnCount: number; toTurnCount: number; fromTurn: RangeTurn | null } {
  const toTurnCount = selected.checkpointTurnCount;
  const fromTurn =
    fromRunId === undefined ? undefined : turns.find((turn) => turn.runId === fromRunId);
  if (fromTurn && fromTurn.checkpointTurnCount < toTurnCount) {
    return { fromTurnCount: Math.max(0, fromTurn.checkpointTurnCount - 1), toTurnCount, fromTurn };
  }
  return { fromTurnCount: Math.max(0, toTurnCount - 1), toTurnCount, fromTurn: null };
}
