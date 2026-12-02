import { mFallback, msg, type M } from "gt-i18n";

/**
 * Why a queued message can't be opened in the composer now, or null when it
 * can. An open question takes the composer over for its answer, so an edit
 * begun then would happen out of sight and could be sent before it is seen.
 */
export function queuedRunEditBlockedReason(
  input: {
    readonly openQuestionCount: number;
  },
  resolve: M = mFallback,
): string | null {
  return input.openQuestionCount > 0
    ? resolve(msg("Answer the question to edit queued messages"))
    : null;
}
