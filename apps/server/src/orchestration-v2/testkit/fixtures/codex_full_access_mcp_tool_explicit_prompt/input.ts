import { MCP_TOOL_APPROVAL_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function codexFullAccessMcpToolExplicitPromptInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: MCP_TOOL_APPROVAL_PROMPT },
      {
        type: "answer_next_user_input_request",
        answers: {
          "mcp_tool_call_approval_exec-0d48b589-6639-4c41-8bb3-4e93f737c9d0": "Cancel",
        },
      },
    ],
  };
}
