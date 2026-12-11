let claudeAgentSdkPromise: Promise<typeof import("@anthropic-ai/claude-agent-sdk")> | undefined;

/** Loads the Claude Agent SDK on first use so server startup skips parsing its 1.3 MB bundle. */
export const loadClaudeAgentSdk = (): Promise<typeof import("@anthropic-ai/claude-agent-sdk")> => {
  claudeAgentSdkPromise ??= import("@anthropic-ai/claude-agent-sdk");
  return claudeAgentSdkPromise;
};
