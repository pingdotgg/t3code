import { MCP_TOOL_APPROVAL_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

export function codexFullAccessMcpToolApprovalInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: MCP_TOOL_APPROVAL_PROMPT }],
  };
}
