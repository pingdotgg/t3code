import type { OrchestratorFixtureInput } from "../shared.ts";

export const CLAUDE_SEND_USER_MESSAGE_PROMPT = [
  "Do exactly this, with no other tool calls:",
  "1) Call SendUserMessage once with the message: **Report:** all checks passed.",
  "2) Then reply with exactly: The report is in the message above.",
].join("\n");

export function claudeSendUserMessageInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: CLAUDE_SEND_USER_MESSAGE_PROMPT }],
  };
}
