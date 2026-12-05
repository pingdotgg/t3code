/**
 * Pure presence / turn-taking mapping for the agent status strip.
 *
 * The inputs are the small, already-derived facts the chat view has: whether a run is
 * generating, how many files the active turn touched, the worktree label, the turn
 * number, and the pending request counts. This module has no React or i18n imports so
 * the derivation can be unit-tested on its own and reused by any surface (composer
 * header, right-panel header, mobile).
 */

export type PresenceStatus = "working" | "waiting" | "idle";

export interface PresenceInput {
  /** Whether the provider is actively generating. `waiting` means paused for the user. */
  readonly status: PresenceStatus;
  /** Distinct files changed by the active turn. */
  readonly editedFileCount: number;
  /** Worktree path or branch label to show as the agent's scope; null when unknown. */
  readonly worktreeLabel: string | null;
  /** 1-based turn number; null when no turn has started. */
  readonly turnNumber: number | null;
  /** Pending approval requests for this thread. */
  readonly approvalCount: number;
  /** Pending question / user-input requests for this thread. */
  readonly userInputCount: number;
  /** Whether the active run can be interrupted right now. */
  readonly interruptible: boolean;
}

export type PresenceState =
  | {
      readonly kind: "working";
      readonly editedFileCount: number;
      readonly worktreeLabel: string | null;
      readonly turnNumber: number | null;
      readonly canInterrupt: boolean;
    }
  | {
      readonly kind: "waiting";
      readonly approvalCount: number;
      readonly userInputCount: number;
      readonly awaitingTotal: number;
      readonly canJump: boolean;
    }
  | { readonly kind: "idle" };

function normalizeCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function normalizeTurn(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : null;
}

function normalizeLabel(value: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Total requests that block the agent. Exported so a caller can show a badge without
 * duplicating the count logic.
 */
export function awaitingCount(input: PresenceInput): number {
  return normalizeCount(input.approvalCount) + normalizeCount(input.userInputCount);
}

/**
 * Map the chat's facts to one of three turn states.
 *
 * A pending request always wins over an active run: a blocked agent cannot be steered,
 * so showing "Working" would hide the approval the user must answer. `status` only
 * distinguishes an actively generating agent from an idle one once nothing is pending.
 * A `waiting` status with no requests is idle rather than a false "Waiting on you".
 */
export function derivePresenceState(input: PresenceInput): PresenceState {
  const approvalCount = normalizeCount(input.approvalCount);
  const userInputCount = normalizeCount(input.userInputCount);
  const awaitingTotal = approvalCount + userInputCount;

  if (awaitingTotal > 0) {
    return {
      kind: "waiting",
      approvalCount,
      userInputCount,
      awaitingTotal,
      canJump: true,
    };
  }

  if (input.status === "working") {
    return {
      kind: "working",
      editedFileCount: normalizeCount(input.editedFileCount),
      worktreeLabel: normalizeLabel(input.worktreeLabel),
      turnNumber: normalizeTurn(input.turnNumber),
      canInterrupt: input.interruptible === true,
    };
  }

  return { kind: "idle" };
}

/** Stable, non-localised one-line summary, used for a11y/telemetry and easy assertions. */
export function presenceSummaryText(state: PresenceState): string {
  switch (state.kind) {
    case "working": {
      const parts = ["Working"];
      const scope: string[] = [];
      if (state.editedFileCount > 0) {
        scope.push(
          `editing ${state.editedFileCount} ${state.editedFileCount === 1 ? "file" : "files"}`,
        );
      }
      if (state.worktreeLabel !== null) scope.push(`in worktree ${state.worktreeLabel}`);
      if (scope.length > 0) parts.push(scope.join(" "));
      if (state.turnNumber !== null) parts.push(`turn ${state.turnNumber}`);
      return parts.join(" · ");
    }
    case "waiting": {
      const parts = ["Waiting on you"];
      if (state.approvalCount > 0) {
        parts.push(
          `${state.approvalCount} ${state.approvalCount === 1 ? "approval" : "approvals"}`,
        );
      }
      if (state.userInputCount > 0) {
        parts.push(
          `${state.userInputCount} ${state.userInputCount === 1 ? "question" : "questions"}`,
        );
      }
      return parts.join(" · ");
    }
    case "idle":
      return "Idle";
  }
}
