// Claude Code 2.1.311 asks again after a final reply with no text, in words the agent takes for the
// user's. This setting, a comma list, makes a successful send count as that reply. It is
// undocumented, so claudeTerminalTool.contract.test.ts runs it against the real CLI.
export const claudeTerminalToolEnvironment = {
  CLAUDE_CODE_TERMINAL_MCP_TOOLS:
    "mcp__t3-code__send_to_user,mcp__t3-code__chat_reply,mcp__t3-code__chat_reply_edit",
};
