import type * as Clock from "effect/Clock";

/**
 * The least time a model takes to answer tool results with a new call. Providers that run sibling
 * calls one after another (Antigravity) start the next a few milliseconds after the last settles.
 */
const MODEL_REPLY_MIN_MS = 250;

/**
 * Groups tool calls into model steps for providers that do not name them. A model sees results
 * only once every call it issued has settled, so a call that starts while one is open shares its
 * step; once all have settled, the next call starts a new step only after new model output or a
 * model reply's time, since until then it is a sibling the provider ran after the others.
 */
export interface ToolStepTracker {
  /** The step of `callId`, assigned when the call is first seen. */
  readonly stepFor: (callId: string) => string;
  readonly settle: (callId: string) => void;
  /** The model started new text or reasoning, or the user spoke. */
  readonly noteOutput: () => void;
}

export function makeToolStepTracker(
  clock: Pick<Clock.Clock, "monotonicTimeNanosUnsafe">,
): ToolStepTracker {
  const stepByCall = new Map<string, string>();
  const open = new Set<string>();
  const nowMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  let current = 0;
  let allSettledAt = Number.NEGATIVE_INFINITY;
  let outputSinceSettled = false;
  return {
    stepFor: (callId) => {
      const known = stepByCall.get(callId);
      if (known !== undefined) return known;
      if (open.size === 0 && (outputSinceSettled || nowMs() - allSettledAt >= MODEL_REPLY_MIN_MS)) {
        current += 1;
      }
      const step = `step:${current}`;
      stepByCall.set(callId, step);
      open.add(callId);
      return step;
    },
    settle: (callId) => {
      if (!open.delete(callId) || open.size > 0) return;
      allSettledAt = nowMs();
      outputSinceSettled = false;
    },
    noteOutput: () => {
      outputSinceSettled = true;
    },
  };
}
