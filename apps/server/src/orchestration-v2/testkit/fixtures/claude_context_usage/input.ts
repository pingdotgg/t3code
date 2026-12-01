import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_CONTEXT_USAGE_PROMPT = "/context";

/** `/context` answers with a synthetic assistant reply that carries a structured `context_usage` twin. */
export function claudeContextUsageInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: CLAUDE_CONTEXT_USAGE_PROMPT }] };
}
