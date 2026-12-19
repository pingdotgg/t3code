import type { EnvironmentId } from "@t3tools/contracts";

// apps/web's prewarmEnvironmentSpeech throttle, shared by the composer and Settings → Voice: a
// model change or unload forgets the attempt, so a hover still waiting cannot undo it.
const PREWARM_INTERVAL_MS = 2 * 60_000;

const attempts = new Map<EnvironmentId, { readonly startedAt: number }>();

/** Claims this environment's prewarm, or null while an earlier one is within the interval. */
export function claimSpeechPrewarm(environmentId: EnvironmentId, now: number) {
  const previous = attempts.get(environmentId);
  if (previous !== undefined && now - previous.startedAt < PREWARM_INTERVAL_MS) return null;
  const attempt = { startedAt: now };
  attempts.set(environmentId, attempt);
  return {
    current: () => attempts.get(environmentId) === attempt,
    release: () => {
      if (attempts.get(environmentId) === attempt) attempts.delete(environmentId);
    },
  };
}

export const forgetSpeechPrewarm = (environmentId: EnvironmentId) => {
  attempts.delete(environmentId);
};
