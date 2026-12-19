export const FINGER_MAJOR_RADIUS_MIN_PT = 13;
export const FINGER_MAJOR_RADIUS_MAX_PT = 27;

export interface TouchPressureInput {
  readonly force?: number | undefined;
  readonly maximumPossibleForce?: number | undefined;
  readonly majorRadius?: number | undefined;
  readonly isPencil?: boolean | undefined;
  readonly baselineRadius?: number | undefined;
  readonly isSimulator?: boolean | undefined;
}

function clampPressure(value: number): number {
  // Scrawl treats zero as missing pressure and switches to velocity tapering.
  return Math.max(0.02, Math.min(1, value));
}

export function normalizeTouchPressure(input: TouchPressureInput): number | undefined {
  const { force = 0, maximumPossibleForce = 0, majorRadius = 0, baselineRadius = 0 } = input;
  if (Number.isFinite(force) && force > 0 && Number.isFinite(maximumPossibleForce)) {
    if (maximumPossibleForce > 0) return clampPressure(force / maximumPossibleForce);
    if (input.isPencil) return clampPressure(force);
  }
  if (input.isPencil || input.isSimulator || !Number.isFinite(majorRadius) || majorRadius <= 0) {
    return undefined;
  }
  const min =
    Number.isFinite(baselineRadius) && baselineRadius > 0
      ? Math.min(FINGER_MAJOR_RADIUS_MIN_PT, baselineRadius)
      : FINGER_MAJOR_RADIUS_MIN_PT;
  return clampPressure((majorRadius - min) / (FINGER_MAJOR_RADIUS_MAX_PT - min));
}
