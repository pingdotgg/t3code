import type { OrchestratorFixtureInput } from "../shared.ts";

const FX_SUBAGENT_MESSAGE_PROMPT =
  'Use the subagent tool to message an agent named reviewer: "Reply with exactly REPORT_ONE". End your turn after sending it.';

/** fx 0.0.17+ answers `message` at once and sends the child's report later on the same tool call. */
export function fxSubagentMessageInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "auto",
    steps: [{ type: "message", text: FX_SUBAGENT_MESSAGE_PROMPT }],
  };
}
