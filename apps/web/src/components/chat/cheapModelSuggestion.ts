import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts";
import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

const SMALL_PROMPT_MAX_CHARS = 160;
const SMALL_TASK_VERBS =
  /\b(rename|typo|what|where|find|list|lookup|look up|explain this line|which|who)\b/i;

/** Local heuristic only: a short prompt that is one line or names a small-task verb. */
export function looksLikeSmallPrompt(prompt: string): boolean {
  const text = prompt.trim();
  if (text.length === 0 || text.length > SMALL_PROMPT_MAX_CHARS) return false;
  return !text.includes("\n") || SMALL_TASK_VERBS.test(text);
}

export function findCheapModelSuggestion(input: {
  readonly prompt: string;
  readonly hasAttachments: boolean;
  readonly selectedInstanceId: ProviderInstanceId;
  readonly selectedModel: string;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
}): {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly name: string;
} | null {
  if (input.hasAttachments || !looksLikeSmallPrompt(input.prompt)) return null;
  const selected = input.providerStatuses.find((p) => p.instanceId === input.selectedInstanceId);
  if (!selected) return null;
  const cheap = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[selected.driver];
  if (!cheap || cheap === input.selectedModel) return null;
  const candidates = [
    selected,
    ...input.providerStatuses.filter((p) => p !== selected && p.driver === selected.driver),
  ];
  for (const provider of candidates) {
    if (!provider.enabled) continue;
    const model = provider.models.find((m) => m.slug === cheap);
    if (model)
      return { instanceId: provider.instanceId, model: cheap, name: model.shortName ?? model.name };
  }
  return null;
}
