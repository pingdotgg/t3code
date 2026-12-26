// OpenCode reports context-window overflow as bare `provider.invalid-request`.
// Check only the last step's live context size, never cumulative turn totals.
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
