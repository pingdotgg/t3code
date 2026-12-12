import { MCP_TOOL_APPROVAL_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function codexFullAccessMcpToolExplicitPromptInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: MCP_TOOL_APPROVAL_PROMPT },
      {
        type: "answer_next_user_input_request",
        answers: {
          "mcp_tool_call_approval_exec-c7a1c0d3-3b5a-4d52-85cb-2ea00dee01d6": "Cancel",
        },
      },
    ],
  };
}
