import * as Effect from "effect/Effect";

const STUCK_JUDGE_VERDICT_THRESHOLD = 0.6;

export interface StuckCommandObservation {
  readonly input: string;
  readonly exitCode: number | null;
  readonly output?: string | null;
}

export interface FailureRepetitionOptions {
  readonly window?: number;
  readonly sameFailThreshold?: number;
  readonly consecutiveFailThreshold?: number;
}

export type FailureRepetitionReason = "same_failing_command" | "consecutive_failures";

export interface FailureRepetitionSignal {
  readonly reason: FailureRepetitionReason;
  readonly count: number;
  readonly normalizedCommand?: string;
  readonly recentFailedCommands: ReadonlyArray<StuckCommandObservation>;
}

export interface StuckJudgeVerdict {
  readonly verdict: number;
  readonly reason: string;
}

export interface EvaluateStuckInput<E = never, R = never> {
  readonly commands: ReadonlyArray<StuckCommandObservation>;
  readonly shadowMode: boolean;
  readonly priorConfirmedHits: number;
  readonly options?: FailureRepetitionOptions;
  readonly judge: (signal: FailureRepetitionSignal) => Effect.Effect<StuckJudgeVerdict, E, R>;
}

export type StuckEvaluationDecision =
  | {
      readonly action: "none";
      readonly rejectedByJudge?: boolean;
    }
  | {
      readonly action: "shadow_log";
      readonly signal: FailureRepetitionSignal;
      readonly verdict: StuckJudgeVerdict;
    }
  | {
      readonly action: "steer_note";
      readonly signal: FailureRepetitionSignal;
      readonly verdict: StuckJudgeVerdict;
    }
  | {
      readonly action: "pause_stretch";
      readonly signal: FailureRepetitionSignal;
      readonly verdict: StuckJudgeVerdict;
    };

const ISO_TIMESTAMP_PATTERN =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g;

function normalizeCommandInput(input: string): string {
  return input
    .trim()
    .replace(ISO_TIMESTAMP_PATTERN, "#")
    .replace(/\b\d+\b/g, "#")
    .replace(/\s+/g, " ");
}

function isFailedCommand(command: StuckCommandObservation): boolean {
  return command.exitCode !== null && command.exitCode !== 0;
}

export function detectFailureRepetition(
  commands: ReadonlyArray<StuckCommandObservation>,
  opts?: FailureRepetitionOptions,
): FailureRepetitionSignal | null {
  const window = opts?.window ?? 8;
  const sameFailThreshold = opts?.sameFailThreshold ?? 3;
  const consecutiveFailThreshold = opts?.consecutiveFailThreshold ?? 4;

  if (commands.length === 0 || window <= 0) {
    return null;
  }

  const recentWindow = commands.slice(-window);
  const failedByNormalized = new Map<string, Array<StuckCommandObservation>>();
  let bestCommand: string | undefined;
  let bestMatches: Array<StuckCommandObservation> | undefined;

  for (const command of recentWindow) {
    if (!isFailedCommand(command)) {
      continue;
    }
    const normalized = normalizeCommandInput(command.input);
    const matches = failedByNormalized.get(normalized) ?? [];
    matches.push(command);
    failedByNormalized.set(normalized, matches);

    if (
      matches.length >= sameFailThreshold &&
      (bestMatches === undefined || matches.length >= bestMatches.length)
    ) {
      bestCommand = normalized;
      bestMatches = matches;
    }
  }

  if (bestCommand !== undefined && bestMatches !== undefined) {
    return {
      reason: "same_failing_command",
      count: bestMatches.length,
      normalizedCommand: bestCommand,
      recentFailedCommands: bestMatches,
    };
  }

  const consecutiveFailed: Array<StuckCommandObservation> = [];
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const command = commands[index]!;
    if (!isFailedCommand(command)) {
      break;
    }
    consecutiveFailed.push(command);
  }

  if (consecutiveFailed.length >= consecutiveFailThreshold) {
    consecutiveFailed.reverse();
    return {
      reason: "consecutive_failures",
      count: consecutiveFailed.length,
      recentFailedCommands: consecutiveFailed,
    };
  }

  return null;
}

export const evaluateStuck = Effect.fn("StuckDetector.evaluateStuck")(function* <
  E = never,
  R = never,
>(input: EvaluateStuckInput<E, R>): Effect.fn.Return<StuckEvaluationDecision, E, R> {
  const signal = detectFailureRepetition(input.commands, input.options);
  if (signal === null) {
    return { action: "none" };
  }

  const verdict = yield* input.judge(signal);
  if (!Number.isFinite(verdict.verdict) || verdict.verdict < STUCK_JUDGE_VERDICT_THRESHOLD) {
    return { action: "none", rejectedByJudge: true };
  }

  if (input.shadowMode) {
    return { action: "shadow_log", signal, verdict };
  }

  if (input.priorConfirmedHits <= 0) {
    return { action: "steer_note", signal, verdict };
  }

  return { action: "pause_stretch", signal, verdict };
});
