import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

export type SonderMarkState = {
  lit: number;
  pulse: boolean;
  diamond: "off" | "on" | "warn";
  diamondFill: number;
};

export type SonderMarkInput = {
  planSteps: { status: "pending" | "running" | "completed" }[] | null;
  working: boolean;
  needsUser: boolean;
  contextPercent: number | null;
};

export type SonderSquare = { x: number; y: number; size: number };
export type SonderCut = "master" | "small";

export const SONDER_MASTER_PATH =
  "M10 10 L25 10 L25 25 L10 25 ZM42.5 10 L57.5 10 L57.5 25 L42.5 25 ZM75 10 L90 10 L90 25 L75 25 ZM10 42.5 L25 42.5 L25 57.5 L10 57.5 ZM50 36.742 L63.258 50 L50 63.258 L36.742 50 ZM75 42.5 L90 42.5 L90 57.5 L75 57.5 ZM10 75 L25 75 L25 90 L10 90 ZM42.5 75 L57.5 75 L57.5 90 L42.5 90 ZM75 75 L90 75 L90 90 L75 90 Z";

export const SONDER_WARN_PERCENT = 80;
export const SONDER_DIAMOND_HALF_DIAGONAL: Record<SonderCut, number> = {
  master: 13.258,
  small: 21.457,
};

const GRID: Record<SonderCut, { offsets: readonly number[]; size: number }> = {
  master: { offsets: [10, 42.5, 75], size: 15 },
  small: { offsets: [10, 43.103, 76.207], size: 13.793 },
};

// Row-major, skipping the centre: TL, TC, TR, ML, MR, BL, BC, BR.
const squaresFor = (cut: SonderCut): readonly SonderSquare[] => {
  const { offsets, size } = GRID[cut];
  return offsets.flatMap((y, row) =>
    offsets.flatMap((x, col) => (row === 1 && col === 1 ? [] : [{ x, y, size }])),
  );
};

const SQUARES = { master: squaresFor("master"), small: squaresFor("small") };

export const SONDER_SMALL_SQUARES = SQUARES.small;
export const sonderSquares = (cut: SonderCut): readonly SonderSquare[] => SQUARES[cut];

const litSquares = (done: number, total: number) =>
  total > 0 ? Math.round((8 * done) / total) : 0;

function buildMarkState(input: Omit<SonderMarkInput, "planSteps">, lit: number): SonderMarkState {
  const percent = input.contextPercent;
  return {
    lit,
    pulse: input.working,
    diamond: input.needsUser
      ? "on"
      : percent !== null && percent >= SONDER_WARN_PERCENT
        ? "warn"
        : "off",
    diamondFill: percent === null ? 0 : Math.min(1, Math.max(0, percent / 100)),
  };
}

export function deriveSonderMarkState(input: SonderMarkInput): SonderMarkState {
  const steps = input.planSteps ?? [];
  return buildMarkState(
    input,
    litSquares(steps.filter((step) => step.status === "completed").length, steps.length),
  );
}

export function shellMarkState(
  shell: Pick<
    EnvironmentThreadShell,
    | "planProgress"
    | "contextPercent"
    | "runtime"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
  >,
): SonderMarkState {
  const progress = shell.planProgress;
  return buildMarkState(
    {
      working: shell.runtime?.status === "running",
      needsUser:
        shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        (shell.pendingSubagentRequest ?? null) !== null,
      contextPercent: shell.contextPercent ?? null,
    },
    progress ? litSquares(progress.done, progress.total) : 0,
  );
}
