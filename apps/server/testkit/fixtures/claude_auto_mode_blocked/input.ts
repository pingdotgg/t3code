import type { OrchestratorFixtureInput } from "../shared.ts";

/** Each prompt has Claude Code block one call: in a subagent, one Claude gets past, one that ends the turn. */
export const CLAUDE_AUTO_MODE_BLOCKED_PROMPTS = [
  "Have a subagent run the install script, then tell me what it reported.",
  "Run the install script, or write the config by hand.",
  "Run the install script and read the config.",
] as const;

export function claudeAutoModeBlockedInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "auto",
    steps: CLAUDE_AUTO_MODE_BLOCKED_PROMPTS.map((text) => ({ type: "message", text })),
  };
}
