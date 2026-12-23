import type { TextGeneratorConfig, TextGeneratorModel } from "@t3tools/contracts";

export interface DiscoveredTextGeneratorModels {
  readonly key: string;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** Keeps a fetched catalog tied to the exact endpoint and credentials that produced it. */
export function textGeneratorConfigKey(config: TextGeneratorConfig): string {
  return JSON.stringify(config);
}

export function discoveredModelsForConfig(
  discovered: DiscoveredTextGeneratorModels | null,
  config: TextGeneratorConfig | null,
): ReadonlyArray<TextGeneratorModel> | null {
  if (config === null || discovered?.key !== textGeneratorConfigKey(config)) return null;
  return discovered.models;
}
