export const BOOT_STEP_BOOTSTRAP = 2;
export const BOOT_STEP_AUTH_SHELL = 3;
export const BOOT_STEP_ROUTER = 4;
export const BOOT_STEP_LOCALE = 5;
export const BOOT_STEP_MOUNTED = 9;

// index.html carries the same formula; the shell runs before any bundle loads.
export function bootStepToLit(
  step: number,
  migration: { current: number; total: number } | null,
): number {
  if (step >= BOOT_STEP_LOCALE && migration && migration.total > 0) {
    return 5 + Math.round((3 * migration.current) / migration.total);
  }
  return step >= BOOT_STEP_LOCALE ? 8 : step;
}

export const reportBootStep = (step: number) => window.__biscuitBootStep?.(step);
