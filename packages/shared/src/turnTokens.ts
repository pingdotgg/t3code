import type { OrchestrationV2DelegatedTaskUsage } from "@t3tools/contracts";

type Tokens = OrchestrationV2DelegatedTaskUsage["tokens"];

/** What several turns used together; null for none. */
export function sumTurnTokens(all: ReadonlyArray<Tokens>): Tokens | null {
  if (all.length === 0) return null;
  const sum = (count: (tokens: Tokens) => number) =>
    all.reduce((total, tokens) => total + count(tokens), 0);
  return {
    status: all.every((tokens) => tokens.status === "complete") ? "complete" : "partial",
    inputTokens: sum((tokens) => tokens.inputTokens),
    cachedInputTokens: sum((tokens) => Math.min(tokens.cachedInputTokens, tokens.inputTokens)),
    cacheCreationTokens: sum((tokens) => tokens.cacheCreationTokens),
    outputTokens: sum((tokens) => tokens.outputTokens),
    reasoningTokens: sum((tokens) => tokens.reasoningTokens),
    totalTokens: sum((tokens) => tokens.totalTokens),
    ...(all.some((tokens) => tokens.otherUsage)
      ? {
          otherUsage: {
            inputTokens: sum((tokens) => tokens.otherUsage?.inputTokens ?? 0),
            outputTokens: sum((tokens) => tokens.otherUsage?.outputTokens ?? 0),
          },
        }
      : {}),
  };
}
