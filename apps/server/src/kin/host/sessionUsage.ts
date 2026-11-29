import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

type Counts = {
  readonly input: number;
  readonly read: number;
  readonly written: number;
  readonly output: number;
};
export const zero: Counts = { input: 0, read: 0, written: 0, output: 0 };
const normalizeCount = (n: number | null | undefined) =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
export const readCounts = (
  usage: {
    readonly input_tokens?: number | null;
    readonly cache_read_input_tokens?: number | null;
    readonly cache_creation_input_tokens?: number | null;
    readonly output_tokens?: number | null;
  },
  prior = zero,
): Counts => ({
  input: normalizeCount(usage.input_tokens) ?? prior.input,
  read: normalizeCount(usage.cache_read_input_tokens) ?? prior.read,
  written: normalizeCount(usage.cache_creation_input_tokens) ?? prior.written,
  output: normalizeCount(usage.output_tokens) ?? prior.output,
});
export const sum = (a: Counts, b: Counts): Counts => ({
  input: a.input + b.input,
  read: a.read + b.read,
  written: a.written + b.written,
  output: a.output + b.output,
});
export const hasUsage = (counts: Counts) => Object.values(counts).some((n) => n > 0);

export const totalsOf = (message: Extract<SDKMessage, { type: "result" }>) =>
  Object.values(message.modelUsage ?? {}).reduce(
    (total, one) =>
      sum(
        total,
        readCounts({
          input_tokens: one.inputTokens,
          cache_read_input_tokens: one.cacheReadInputTokens,
          cache_creation_input_tokens: one.cacheCreationInputTokens,
          output_tokens: one.outputTokens,
        }),
      ),
    zero,
  );

export const sdkCostOf = (cost: number) => (Number.isFinite(cost) && cost >= 0 ? cost : null);

export type SessionUsage = {
  readonly counts: Counts;
  readonly cost: number | null;
};

export const growthOf = (total: Counts, before: Counts) => {
  const delta = {
    input: total.input - before.input,
    read: total.read - before.read,
    written: total.written - before.written,
    output: total.output - before.output,
  };
  return Object.values(delta).every((n) => n >= 0) && hasUsage(delta) ? delta : undefined;
};
