/**
 * Why an OpenCode execution failed as oversized.
 *
 * OpenCode reports a session that outgrew the model's context window as a
 * bare `provider.invalid-request` ("The request contains invalid parameters"),
 * which reads as a bug in the request. Retrying the same run then fails
 * identically, because the history that broke the request is still there.
 * This maps that case to an actionable message: fork from an earlier
 * completed run or start a fresh thread.
 *
 * Only fires with per-request size evidence: the last step's live context
 * size (`input + cache.read + cache.write + output`) must already meet a
 * known positive window. Cumulative turn totals are deliberately not used —
 * several steps that each fit the window can sum past it, and a later
 * unrelated rejection must keep its original error. Unknown windows and
 * step-less failures are left alone for the same reason.
 */
export const oversizedSessionMessage = (input: {
  readonly errorType: string | undefined;
  readonly lastStepTokens: number | undefined;
  readonly windowTokens: number | undefined;
}): string | null => {
  if (input.errorType !== "provider.invalid-request") return null;
  if (
    input.windowTokens === undefined ||
    input.windowTokens <= 0 ||
    input.lastStepTokens === undefined
  ) {
    return null;
  }
  if (input.lastStepTokens < input.windowTokens) return null;
  const used = input.lastStepTokens.toLocaleString("en-US");
  const window = input.windowTokens.toLocaleString("en-US");
  return (
    `This session has grown past the model's context window ` +
    `(${used} tokens used of ${window}). ` +
    `Fork from an earlier completed run or start a fresh thread; ` +
    `retrying this run will fail the same way.`
  );
};
