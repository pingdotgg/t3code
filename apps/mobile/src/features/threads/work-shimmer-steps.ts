import { createContext } from "react";
import { Platform } from "react-native";

/** False for a thread feed row that is scrolled out of view. Labels outside the feed keep the default. */
export const WorkShimmerRowVisibleContext = createContext(true);

export const SHIMMER_SWEEP_MS = 1_350;
export const SHIMMER_PAUSE_MS = 1_450;
// Android asks for a high refresh rate while a view redraws less than 100 ms apart, and 12 steps
// (112 ms) are within a late timer of that, so Android steps every 150 ms.
export const SHIMMER_STEPS = Platform.OS === "android" ? 9 : 12;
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
