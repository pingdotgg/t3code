import { selectPendingBotDecisions } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type { BotDecision, BotDecisionId } from "@t3tools/contracts";

export interface BotTimelineAnchorRow {
  readonly id: string;
  readonly kind: string;
  readonly createdAt: string | null;
  readonly message?: { readonly role: string };
}

export interface AnchoredBotDecisions {
  readonly byRowId: ReadonlyMap<string, ReadonlyArray<BotDecision>>;
  readonly unanchored: ReadonlyArray<BotDecision>;
}

const CLOCK_SKEW_TOLERANCE_MS = 2_000;

interface TurnSpan {
  readonly startMs: number;
  readonly anchorRowId: string;
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function isTransientRow(kind: string): boolean {
  return kind === "working" || kind === "thinking" || kind === "assistant-meta";
}

function pickAnchorRowId(
  rows: ReadonlyArray<BotTimelineAnchorRow>,
  startIndex: number,
  endIndex: number,
): string {
  for (let index = endIndex; index >= startIndex; index -= 1) {
    const row = rows[index];
    if (row !== undefined && row.kind === "message" && row.message?.role === "assistant") {
      return row.id;
    }
  }
  for (let index = endIndex; index >= startIndex; index -= 1) {
    const row = rows[index];
    if (row !== undefined && !isTransientRow(row.kind)) {
      return row.id;
    }
  }
  return rows[endIndex]!.id;
}

function buildTurnSpans(rows: ReadonlyArray<BotTimelineAnchorRow>): ReadonlyArray<TurnSpan> {
  const userStarts: Array<{ readonly index: number; readonly startMs: number }> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined || row.kind !== "message" || row.message?.role !== "user") continue;
    const startMs = parseIsoMs(row.createdAt);
    if (startMs === null) continue;
    userStarts.push({ index, startMs });
  }

  return userStarts.map((turn, turnIndex) => {
    const nextStart = userStarts[turnIndex + 1]?.index ?? rows.length;
    const endIndex = Math.max(turn.index, nextStart - 1);
    return {
      startMs: turn.startMs,
      anchorRowId: pickAnchorRowId(rows, turn.index, endIndex),
    };
  });
}

/**
 * Anchors each bot decision chronologically after the turn that proposed it so approval cards stay
 * inline with their triggering exchange instead of sticking to the bottom of later turns.
 */
export function anchorBotDecisionsToRows(input: {
  readonly rows: ReadonlyArray<BotTimelineAnchorRow>;
  readonly decisions: ReadonlyArray<BotDecision>;
  readonly nowMs: number;
  readonly settledInViewIds?: ReadonlySet<BotDecisionId>;
}): AnchoredBotDecisions {
  const { rows, decisions, nowMs, settledInViewIds } = input;
  const turns = buildTurnSpans(rows);
  const firstTurnStartMs = turns[0]?.startMs ?? null;

  const pendingDecisions = selectPendingBotDecisions(decisions, nowMs);
  const pendingIds = new Set(pendingDecisions.map((decision) => decision.id));

  const settledDecisions = decisions.filter((decision) => {
    if (decision.state === "pending" || pendingIds.has(decision.id)) return false;
    if (settledInViewIds?.has(decision.id) === true) return true;
    const createdMs = parseIsoMs(decision.createdAt);
    return (
      firstTurnStartMs !== null &&
      createdMs !== null &&
      createdMs >= firstTurnStartMs - CLOCK_SKEW_TOLERANCE_MS
    );
  });

  const ordered = [...pendingDecisions, ...settledDecisions].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );

  const byRowId = new Map<string, Array<BotDecision>>();
  const unanchored: Array<BotDecision> = [];

  const appendToRow = (rowId: string, decision: BotDecision) => {
    const list = byRowId.get(rowId);
    if (list === undefined) {
      byRowId.set(rowId, [decision]);
    } else {
      list.push(decision);
    }
  };

  for (const decision of ordered) {
    if (rows.length === 0) {
      if (decision.state === "pending") unanchored.push(decision);
      continue;
    }

    if (turns.length === 0) {
      appendToRow(pickAnchorRowId(rows, 0, rows.length - 1), decision);
      continue;
    }

    const decisionMs = parseIsoMs(decision.createdAt);
    if (decisionMs === null) {
      if (decision.state === "pending") unanchored.push(decision);
      continue;
    }

    let matchedTurn: TurnSpan | null = null;
    for (const turn of turns) {
      if (turn.startMs <= decisionMs + CLOCK_SKEW_TOLERANCE_MS) {
        matchedTurn = turn;
      } else {
        break;
      }
    }

    if (matchedTurn !== null) {
      appendToRow(matchedTurn.anchorRowId, decision);
    } else if (decision.state === "pending") {
      unanchored.push(decision);
    }
  }

  return { byRowId, unanchored };
}
