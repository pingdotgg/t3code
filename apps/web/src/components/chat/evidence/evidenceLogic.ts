import type { WorkLogEntry } from "../../../session-logic";

/**
 * Non-numerical outcome of a recorded check. This is deliberately a word, never
 * a percentage or confidence score: calibration research shows scalar signals
 * do not reliably help and are read as confidence when they are only history.
 */
export type CheckOutcome = "passed" | "failed" | "unknown";

export interface EvidenceCheck {
  /** Activity-log entry id, for linking back to the source row. */
  readonly sourceId: string;
  readonly command: string;
  readonly outcome: CheckOutcome;
  /** Whether the command is a test/check/verify command (used by the nudge). */
  readonly isVerification: boolean;
}

export interface EvidenceFile {
  readonly path: string;
  /** Activity-log entry ids that touched this path. */
  readonly sourceIds: readonly string[];
  readonly operation?: string;
}

export type EvidenceGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usage_limited"
  | "budget_limited"
  | "complete"
  | "unknown";

export interface EvidenceGoalInput {
  readonly status: string;
  readonly objective?: string | null;
  readonly sourceId?: string;
}

export interface EvidenceGoal {
  readonly status: EvidenceGoalStatus;
  readonly objective?: string;
  readonly sourceId: string;
}

export interface EvidenceSummary {
  readonly checks: readonly EvidenceCheck[];
  readonly files: readonly EvidenceFile[];
  readonly goal: EvidenceGoal | null;
  /** Files changed this turn but no test/check command recorded. */
  readonly looksDoneButIsnt: boolean;
}

const VERIFICATION_COMMAND =
  /\b(test|tests|testing|pytest|vitest|jest|mocha|nextest|lint|linting|clippy|typecheck|type-check|tsc|check|checks|verify|coverage|audit|fmt|format|build)\b/iu;

const GOAL_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
]);

/** Conservative: only clear verification verbs count, so the nudge errs on showing itself. */
export function isVerificationCommand(command: string): boolean {
  return VERIFICATION_COMMAND.test(command.trim().toLowerCase());
}

function payloadRecord(entry: WorkLogEntry): Record<string, unknown> | null {
  for (const candidate of [entry.structuredPayload, entry.toolData]) {
    if (candidate !== null && typeof candidate === "object") {
      return candidate as Record<string, unknown>;
    }
  }
  return null;
}

function commandPayload(entry: WorkLogEntry): Record<string, unknown> | null {
  const payload = payloadRecord(entry);
  return payload?.type === "command_execution" ? payload : null;
}

function isCommandEntry(entry: WorkLogEntry): boolean {
  return (
    entry.itemType === "command_execution" ||
    entry.command !== undefined ||
    commandPayload(entry) !== null
  );
}

export function checkOutcome(entry: WorkLogEntry): CheckOutcome {
  const payload = commandPayload(entry);
  const status =
    entry.toolLifecycleStatus ??
    (typeof payload?.status === "string" ? payload.status : undefined);

  if (status === "failed" || status === "declined" || status === "stopped") return "failed";
  if (status === "cancelled" || status === "interrupted") return "unknown";
  if (typeof payload?.exitCode === "number" && Number.isFinite(payload.exitCode)) {
    return payload.exitCode === 0 ? "passed" : "failed";
  }
  if (payload?.outputIndicatesFailure === true) return "failed";
  if (status === "completed") return "passed";
  return "unknown";
}

export function touchedFiles(entry: WorkLogEntry): readonly EvidenceFile[] {
  const payload = payloadRecord(entry);
  const isFileEntry =
    entry.itemType === "file_change" ||
    entry.itemType === "checkpoint" ||
    payload?.type === "file_change" ||
    payload?.type === "checkpoint";
  if (!isFileEntry) return [];

  const paths = entry.changedFiles ?? [];
  if (paths.length === 0) return [];

  const operations = new Map<string, string>();
  if (payload?.type === "file_change" && Array.isArray(payload.changes)) {
    for (const change of payload.changes as ReadonlyArray<Record<string, unknown>>) {
      if (
        change !== null &&
        typeof change === "object" &&
        typeof change.path === "string" &&
        typeof change.operation === "string"
      ) {
        operations.set(change.path, change.operation);
      }
    }
  }

  const files = new Map<string, EvidenceFile>();
  for (const path of paths) {
    const operation = operations.get(path);
    const existing = files.get(path);
    if (existing === undefined) {
      files.set(path, {
        path,
        sourceIds: [entry.id],
        ...(operation === undefined ? {} : { operation }),
      });
    } else {
      files.set(path, {
        ...existing,
        sourceIds: [...existing.sourceIds, entry.id],
        ...(existing.operation === undefined && operation !== undefined ? { operation } : {}),
      });
    }
  }
  return [...files.values()];
}

export function normalizeGoal(goal: EvidenceGoalInput | null | undefined): EvidenceGoal | null {
  if (goal === null || goal === undefined) return null;
  return {
    status: GOAL_STATUSES.has(goal.status) ? (goal.status as EvidenceGoalStatus) : "unknown",
    ...(goal.objective ? { objective: goal.objective } : {}),
    sourceId: goal.sourceId ?? "goal",
  };
}

/** Scopes an activity log to one turn. Pass the already-scoped slice when available. */
export function entriesForRun(
  entries: readonly WorkLogEntry[],
  runId: string | null | undefined,
): readonly WorkLogEntry[] {
  if (runId === null || runId === undefined) return entries;
  return entries.filter((entry) => entry.runId === runId);
}

export function summarizeEvidence(
  entries: readonly WorkLogEntry[],
  goal?: EvidenceGoalInput | null,
): EvidenceSummary {
  const checks: EvidenceCheck[] = [];
  const files = new Map<string, EvidenceFile>();

  for (const entry of entries) {
    if (isCommandEntry(entry)) {
      const command = entry.command ?? entry.rawCommand ?? "";
      checks.push({
        sourceId: entry.id,
        command,
        outcome: checkOutcome(entry),
        isVerification: isVerificationCommand(command),
      });
    }
    for (const file of touchedFiles(entry)) {
      const existing = files.get(file.path);
      files.set(
        file.path,
        existing === undefined
          ? file
          : {
              path: file.path,
              sourceIds: [...existing.sourceIds, ...file.sourceIds],
              ...(existing.operation ?? file.operation
                ? { operation: existing.operation ?? file.operation }
                : {}),
            },
      );
    }
  }

  return {
    checks,
    files: [...files.values()],
    goal: normalizeGoal(goal),
    looksDoneButIsnt: files.size > 0 && !checks.some((check) => check.isVerification),
  };
}
