import { type OrchestrationV2AppThread, threadLowEnergyActive } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isProviderCommand } from "./runOutput.ts";

/** Appended to each user message while a thread's low-energy mode is on. */
const LOW_ENERGY_INSTRUCTIONS = `<t3_code_instructions>
## Low-energy mode

The user is tired. Keep full technical rigor, and make your reply cheap to read:
- Lead with a bold one- or two-line answer or verdict. Offer the detail instead of writing it out.
- Shape follows content. A small answer: one to three bullets. Comparisons, status or options: a compact table or a ✓ / → / ✗ list. Flows, architecture, before → after or trade-offs between options: a clean, high-contrast visual through \`html_preview\` then \`html_render\`, or a Mermaid diagram where those tools are absent.
- Ask for one decision at a time, as concrete choices with a recommended default (\`A (recommended) / B / C\`, or your question tool), never an open question.
- Show concrete examples and artifacts rather than prose.
- Talk as a peer: no cheerleading, no advice to rest or take a break.

This shapes your chat replies only. A format or level of detail the user asks for wins, and failures, risks, blockers and unverified work are always stated. T3 Code adds this note to each message while the mode is on. Without it, reply as usual.
</t3_code_instructions>`;

/**
 * The message text with the low-energy note when the thread has the mode on. Commands and turns a
 * program reads (an output schema) go out unchanged. Settings are read per message, so a change
 * reaches the next turn or steer.
 */
export const withLowEnergyNote = Effect.fn("orchestrationV2.withLowEnergyNote")(function* (input: {
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly thread: Pick<OrchestrationV2AppThread, "lowEnergy" | "lineage" | "delegatedFrom">;
  readonly message: { readonly role: string; readonly text: string };
  readonly text: string;
  readonly hasOutputSchema: boolean;
}) {
  if (
    input.hasOutputSchema ||
    input.text.trim() === "" ||
    isSlashCommandMessage(input.message) ||
    isProviderCommand(input.message)
  ) {
    return input.text;
  }
  const lowEnergyMode = yield* input.settings.getSettings.pipe(
    Effect.map((current) => current.lowEnergyMode),
    Effect.orElseSucceed(() => false),
  );
  return threadLowEnergyActive(input.thread, lowEnergyMode)
    ? `${input.text}\n\n${LOW_ENERGY_INSTRUCTIONS}`
    : input.text;
});
