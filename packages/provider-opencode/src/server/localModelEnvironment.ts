import { settingsSecretLiteral } from "@t3tools/contracts";
import { parse, type ParseError } from "jsonc-parser";
import type { OpenCodeSettings } from "../settings.ts";

const apiKeyVariable = "T3_OPENCODE_LOCAL_MODEL_API_KEY";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function localModelEnvironment(
  config: OpenCodeSettings,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const { localModelUrl, localModelId, localModelApiKey } = config;
  if (!localModelUrl || !localModelId || config.serverUrl) return environment;

  const baseURL = URL.parse(localModelUrl);
  if (
    !baseURL ||
    !["http:", "https:"].includes(baseURL.protocol) ||
    baseURL.username ||
    baseURL.password ||
    baseURL.search ||
    baseURL.hash
  ) {
    throw new Error(
      "Enter an HTTP or HTTPS local model API URL without credentials or query parameters.",
    );
  }

  const errors: ParseError[] = [];
  const inlineConfig: unknown = parse(environment.OPENCODE_CONFIG_CONTENT?.trim() || "{}", errors, {
    allowTrailingComma: true,
  });
  if (!isRecord(inlineConfig) || errors.length > 0) {
    throw new Error("OPENCODE_CONFIG_CONTENT must be a JSON or JSONC object.");
  }

  const apiKey = localModelApiKey ? settingsSecretLiteral(localModelApiKey) : "";
  return {
    ...environment,
    ...(apiKey ? { [apiKeyVariable]: apiKey } : {}),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...inlineConfig,
      providers: {
        ...(isRecord(inlineConfig.providers) ? inlineConfig.providers : {}),
        "t3-local": {
          name: "Local models",
          package: "@opencode/ai/providers/openai-compatible",
          ...(apiKey ? { env: [apiKeyVariable] } : {}),
          settings: { baseURL: baseURL.href.replace(/\/+$/, "") },
          models: {
            [localModelId]: { name: localModelId, capabilities: { tools: true } },
          },
        },
      },
    }),
  };
}
