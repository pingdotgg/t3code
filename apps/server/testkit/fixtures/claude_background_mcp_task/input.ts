import { claudeBackgroundWakeResultLabel } from "../../../src/orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_BACKGROUND_MCP_TASK_PROMPT = [
  "Do exactly this, with no other tool calls than the ones needed for it:",
  '1) Call the export tool of the files MCP server once, with folder "docs" and seconds 20.',
  "2) When it is moved to the background, reply with exactly STARTED and stop. Do not poll or wait for it.",
  "3) When its completion is reported later, reply with exactly EXPORT_DONE and stop.",
].join("\n");

export function claudeBackgroundMcpTaskInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: CLAUDE_BACKGROUND_MCP_TASK_PROMPT },
      {
        type: "await_run_status",
        targetRunIndex: 2,
        status: "running",
        waitForTurnItemType: "assistant_message",
      },
      { type: "release_replay_gate", label: claudeBackgroundWakeResultLabel(1) },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}
