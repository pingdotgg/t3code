import type { OrchestratorFixtureInput } from "../shared.ts";

/** `/context` answers with a synthetic assistant reply that carries a structured `context_usage` twin. */
export function claudeContextUsageInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: "/context" }] };
}
