import { type OrchestrationV2AppThread, threadLowEnergyActive } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isProviderCommand } from "./runOutput.ts";

/**
 * Appended to each user message while a thread's low-energy mode is on. A user's own
 * `low-energy` skill (from their agent setup) wins; the short fallback covers harnesses without it.
 */
const LOW_ENERGY_INSTRUCTIONS = `<t3_code_instructions>
Low-energy mode is on for this thread: the user is tired. First, invoke your \`low-energy\` skill if you have one, and follow it. Only without that skill, use this fallback: keep full technical rigor and make replies cheap to read. Lead with a bold one- or two-line answer, keep the rest short, show comparisons and status as tables or ✓ / → / ✗ lists and flows or trade-offs as diagrams, and ask for one decision at a time with a recommended default. Requested formats win, failures and risks are always stated, and no advice to rest.

T3 Code adds this note to each message while the mode is on. A message without it means the mode has ended: reply as usual.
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
