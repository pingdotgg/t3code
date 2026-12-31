export const SHIMMER_SWEEP_MS = 1_350;
export const SHIMMER_PAUSE_MS = 1_450;
export const SHIMMER_STEPS = 12;
const SHIMMER_STEP_MS = SHIMMER_SWEEP_MS / SHIMMER_STEPS;

// No progress updates run during the pause. Progress 0 and 1 both sit off the
// content, so the cycle only needs steps 1 through SHIMMER_STEPS.
export function startShimmerSteps(progress: { setValue(value: number): void }): () => void {
  let step = 0;
  let timer: ReturnType<typeof setTimeout>;
  const advance = () => {
    step = (step % SHIMMER_STEPS) + 1;
    progress.setValue(step / SHIMMER_STEPS);
    timer = setTimeout(
      advance,
      step === SHIMMER_STEPS ? SHIMMER_PAUSE_MS + SHIMMER_STEP_MS : SHIMMER_STEP_MS,
    );
  };
  timer = setTimeout(advance, SHIMMER_STEP_MS);
  return () => clearTimeout(timer);
}

// Four discrete opacity steps (400 ms apart) followed by a 1,600 ms quiet pause
// match the 2.8 s cycle with 3x fewer ticks and a >1 s idle gap per cycle.
export const ANDROID_SHIMMER_OPACITIES = [0.78, 0.58, 0.78, 1] as const;
export const ANDROID_SHIMMER_STEP_MS = 400;
export const ANDROID_SHIMMER_PAUSE_MS = 1_600;

type OpacityListener = (opacity: number) => void;

const androidOpacityListeners = new Set<OpacityListener>();
let androidStepIndex = ANDROID_SHIMMER_OPACITIES.length - 1;
let androidTimer: ReturnType<typeof setTimeout> | null = null;

function advanceAndroidShimmer() {
  androidStepIndex = (androidStepIndex + 1) % ANDROID_SHIMMER_OPACITIES.length;
  const opacity = ANDROID_SHIMMER_OPACITIES[androidStepIndex]!;
  for (const listener of androidOpacityListeners) {
    listener(opacity);
  }
  const delay =
    androidStepIndex === ANDROID_SHIMMER_OPACITIES.length - 1
      ? ANDROID_SHIMMER_PAUSE_MS
      : ANDROID_SHIMMER_STEP_MS;
  androidTimer = setTimeout(advanceAndroidShimmer, delay);
}

/**
 * Shared low-cadence opacity pulse for Android work rows so multiple active rows
 * pulse on the same frame and no timer runs when none are active.
 */
export function subscribeAndroidShimmerOpacity(listener: OpacityListener): () => void {
  androidOpacityListeners.add(listener);
  if (androidTimer === null) {
    androidStepIndex = ANDROID_SHIMMER_OPACITIES.length - 1;
    androidTimer = setTimeout(advanceAndroidShimmer, ANDROID_SHIMMER_STEP_MS);
  }
  return () => {
    androidOpacityListeners.delete(listener);
    if (androidOpacityListeners.size === 0 && androidTimer !== null) {
      clearTimeout(androidTimer);
      androidTimer = null;
      androidStepIndex = ANDROID_SHIMMER_OPACITIES.length - 1;
    }
  };
}

export function readAndroidShimmerOpacity(): number {
  return ANDROID_SHIMMER_OPACITIES[androidStepIndex]!;
}
