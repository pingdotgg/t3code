import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";

// Accepting a suggestion inserts only text, so repeating this prompt drops its attachments.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterV2TurnInput, "message" | "inlineContextLength">,
  suggestion: string,
): boolean {
  return (
    turn.message.attachments.length > 0 &&
    (turn.message.originalText ?? turn.message.text.slice(turn.inlineContextLength))
      .trim()
      .toLowerCase() === suggestion.toLowerCase()
  );
}
