import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

// apps/web's prewarmEnvironmentSpeech throttle, shared by the composer and Settings → Voice: a
// model change or unload forgets the attempt, so a hover still waiting cannot undo it.
const PREWARM_INTERVAL_MS = 2 * 60_000;

export interface SpeechPrewarmClaim {
  readonly current: () => boolean;
  readonly release: () => void;
}

/** The page's speech prewarm attempts, one per environment. */
export class SpeechPrewarm extends Context.Service<
  SpeechPrewarm,
  {
    /** Claims this environment's prewarm, or null while an earlier one is within the interval. */
    readonly claim: (environmentId: EnvironmentId, now: number) => SpeechPrewarmClaim | null;
    readonly forget: (environmentId: EnvironmentId) => void;
  }
>()("@t3tools/web-effect/services/SpeechPrewarm") {}

export const layer = Layer.sync(SpeechPrewarm, () => {
  const attempts = new Map<EnvironmentId, { readonly startedAt: number }>();
  return SpeechPrewarm.of({
    claim: (environmentId, now) => {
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
    },
    forget: (environmentId) => {
      attempts.delete(environmentId);
    },
  });
});
