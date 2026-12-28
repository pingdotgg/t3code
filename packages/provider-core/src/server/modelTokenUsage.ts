import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

type ModelUsage = NonNullable<TurnTokenUsage["modelUsage"]>[number];
export type ModelTokens = Omit<ModelUsage, "model">;

/** One turn's tokens by model. The undefined key holds steps whose model was not reported. */
export type ModelTokenLedger = Map<string | undefined, ModelTokens>;

export function addModelTokens(
  ledger: ModelTokenLedger,
  model: string | undefined,
  tokens: ModelTokens,
): void {
  const known = ledger.get(model);
  ledger.set(model, {
    inputTokens: tokens.inputTokens + (known?.inputTokens ?? 0),
    cachedInputTokens: tokens.cachedInputTokens + (known?.cachedInputTokens ?? 0),
    outputTokens: tokens.outputTokens + (known?.outputTokens ?? 0),
  });
}

/**
 * The `modelUsage` field, when every step's model is known. `needed` asks for it on a turn whose
 * tokens all went to one model but whose other fields don't say so.
 */
export function turnModelUsage(
  ledger: ModelTokenLedger,
  needed: boolean,
): Pick<TurnTokenUsage, "modelUsage"> {
  const modelUsage = [...ledger].flatMap(([model, tokens]) =>
    model === undefined ? [] : [{ model, ...tokens }],
  );
  return modelUsage.length > (needed ? 0 : 1) && modelUsage.length === ledger.size
    ? { modelUsage }
    : {};
}
