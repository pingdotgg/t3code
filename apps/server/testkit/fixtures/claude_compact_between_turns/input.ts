import {
  CLAUDE_COMPACT_FIRST_PROMPT,
  CLAUDE_COMPACT_LAST_FRAME_LABEL,
} from "../claude_compact_after_peer_turn/input.ts";
import type { OrchestratorFixtureInput } from "../shared.ts";

// A plugin runs /compact once the turn has ended, with no prompt from Dum-E.
export function claudeCompactBetweenTurnsInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: CLAUDE_COMPACT_FIRST_PROMPT },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
      { type: "release_replay_gate", label: CLAUDE_COMPACT_LAST_FRAME_LABEL },
    ],
  };
}
