import type { AcpPromptUsage } from "@t3tools/provider-acp/server/adapter";
import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import type * as EffectAcpSchema from "effect-acp/compat";

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Grok Build (1.0.122) sends no `usage` and no `usage_update`. Its prompt response carries both in
 * `_meta`: `usage` for the turn, where input includes cached reads and output includes reasoning,
 * and `totalTokens` for what the conversation holds now. A model's window is in its list entry's
 * `_meta`.
 */
export function readGrokPromptUsage(
  result: EffectAcpSchema.PromptResponse,
  models: EffectAcpSchema.SessionModelState | null | undefined,
): AcpPromptUsage {
  const meta = unknownRecord(result._meta);
  const usage = unknownRecord(meta?.usage);
  const inputTokens = count(usage?.inputTokens);
  const outputTokens = count(usage?.outputTokens);
  const usedTokens = count(meta?.totalTokens);
  const cachedReadTokens = count(usage?.cachedReadTokens);
  const cachedWriteTokens = count(usage?.cacheCreationTokens);
  const thoughtTokens = count(usage?.reasoningTokens);
  const modelId =
    typeof meta?.modelId === "string" && meta.modelId.length > 0
      ? meta.modelId
      : models?.currentModelId;
  const model = models?.availableModels.find((entry) => entry.modelId === modelId);
  const maxTokens = count(unknownRecord(model?._meta)?.totalContextTokens) || undefined;
  return {
    ...(inputTokens === undefined || outputTokens === undefined
      ? {}
      : {
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
            ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
            ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
          },
        }),
    ...(usedTokens === undefined
      ? {}
      : { contextUsage: { usedTokens, ...(maxTokens === undefined ? {} : { maxTokens }) } }),
  };
}
