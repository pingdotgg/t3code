export const leanPiTools = ["orchestrator_capabilities", "delegate_task", "task_status"];

export function providerConfig(driver, { id, name, baseUrl, models }) {
  const provider = `t3-local-${id}`;
  const first = models[0].id;
  switch (driver) {
    case "pi":
      return {
        environment: {
          T3_LOCAL_INFERENCE_URL: baseUrl,
          T3_LOCAL_INFERENCE_PROVIDER: provider,
          T3_PI_MCP_TOOL_ALLOWLIST: leanPiTools.join(","),
        },
        extension: "pi-extension.mjs",
        model: `${provider}/${first}`,
      };
    case "opencode":
      return {
        provider: {
          [provider]: {
            name,
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: baseUrl, apiKey: "{env:T3_LOCAL_INFERENCE_TOKEN}" },
            models: Object.fromEntries(models.map(({ id }) => [id, { name: id }])),
          },
        },
        model: `${provider}/${first}`,
      };
    case "codex":
      return {
        model_provider: provider,
        model: first,
        model_providers: {
          [provider]: {
            name,
            base_url: baseUrl,
            wire_api: "responses",
            env_key: "T3_LOCAL_INFERENCE_TOKEN",
          },
        },
      };
    default:
      throw new Error("Select pi, opencode, or codex.");
  }
}
