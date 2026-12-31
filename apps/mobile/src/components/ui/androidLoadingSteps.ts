export const ANDROID_SPINNER_STEPS = 12;
export const ANDROID_SPINNER_STEP_MS = 100;

export interface AndroidLoadingAnimationState {
  readonly enabled: boolean;
  readonly screenIsFocused: boolean;
  readonly inSidebar: boolean;
  readonly paneVisible: boolean;
  readonly tabActive: boolean;
  readonly sheetOpen: boolean;
  readonly appIsActive: boolean;
  readonly reduceMotion: boolean;
}

export function shouldAnimateAndroidLoading(state: AndroidLoadingAnimationState): boolean {
  return (
    state.enabled &&
    (state.screenIsFocused || state.inSidebar) &&
    state.paneVisible &&
    state.tabActive &&
    state.sheetOpen &&
    state.appIsActive &&
    !state.reduceMotion
  );
}

type StepListener = (step: number) => void;

const stepListeners = new Set<StepListener>();
let currentStep = 0;
let stepTimer: ReturnType<typeof setInterval> | null = null;

function advanceSpinnerStep() {
  currentStep = (currentStep + 1) % ANDROID_SPINNER_STEPS;
  for (const listener of stepListeners) {
    listener(currentStep);
  }
}

/**
 * Shared 10 Hz step clock so every visible Android spinner advances on the same
 * frame and no timer runs when none are active.
 */
export function subscribeAndroidSpinnerStep(listener: StepListener): () => void {
  stepListeners.add(listener);
  if (stepTimer === null) {
    stepTimer = setInterval(advanceSpinnerStep, ANDROID_SPINNER_STEP_MS);
  }
  return () => {
    stepListeners.delete(listener);
    if (stepListeners.size === 0 && stepTimer !== null) {
      clearInterval(stepTimer);
      stepTimer = null;
    }
  };
}

export function readAndroidSpinnerStep(): number {
  return currentStep;
}
