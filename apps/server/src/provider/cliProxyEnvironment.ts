export const competingCliEnvironment = {
  codex: {
    OPENAI_API_KEY: "",
    CODEX_API_KEY: "",
    OPENAI_BASE_URL: "",
    ACCESS_TOKEN: "",
    T3CODE_CODEX_LAUNCH_ARGS: "",
  },
  claudeAgent: {
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_BASE_URL: "",
    ANTHROPIC_CUSTOM_HEADERS: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CLAUDE_CODE_USE_BEDROCK: "0",
    CLAUDE_CODE_USE_VERTEX: "0",
    CLAUDE_CODE_USE_FOUNDRY: "0",
  },
} as const;
