import { multiTurnInput } from "../multi_turn/input.ts";
import type { OrchestratorFixtureInput } from "../shared.ts";

/** Keeps the recording machine's hooks out of the transcript; seed it when recording and replaying. */
export const CLAUDE_MISSING_CONVERSATION_WORKSPACE_FILES = {
  ".claude/settings.json": `${JSON.stringify({ disableAllHooks: true }, null, 2)}\n`,
} as const;

export function claudeMissingConversationInput(): OrchestratorFixtureInput {
  return { ...multiTurnInput(), workspaceFiles: CLAUDE_MISSING_CONVERSATION_WORKSPACE_FILES };
}
