import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { OpenCodeSettings } from "../settings.ts";
import { localModelEnvironment } from "./localModelEnvironment.ts";

const settings = Schema.decodeUnknownSync(OpenCodeSettings);

describe("localModelEnvironment", () => {
  it("adds a tool-capable local model and keeps the existing inline configuration", () => {
    const environment = localModelEnvironment(
      settings({
        localModelUrl: "http://127.0.0.1:8000/v1/",
        localModelId: "mlx-community/example",
        localModelApiKey: "test-key",
      }),
      { OPENCODE_CONFIG_CONTENT: '{ /* keep */ "providers": { "existing": {} }, }' },
    );

    expect(JSON.parse(environment.OPENCODE_CONFIG_CONTENT ?? "")).toEqual({
      providers: {
        existing: {},
        "t3-local": {
          name: "Local models",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["T3_OPENCODE_LOCAL_MODEL_API_KEY"],
          settings: { baseURL: "http://127.0.0.1:8000/v1" },
          models: {
            "mlx-community/example": {
              name: "mlx-community/example",
              capabilities: { tools: true },
            },
          },
        },
      },
    });
    expect(environment.T3_OPENCODE_LOCAL_MODEL_API_KEY).toBe("test-key");
  });

  it("passes through settings for existing instances and external OpenCode servers", () => {
    const environment = { OPENCODE_CONFIG_CONTENT: "{}" };
    expect(localModelEnvironment(settings({}), environment)).toBe(environment);
    expect(
      localModelEnvironment(
        settings({
          serverUrl: "http://127.0.0.1:4096",
          localModelUrl: "http://127.0.0.1:11434/v1",
          localModelId: "qwen3-coder:latest",
        }),
        environment,
      ),
    ).toBe(environment);
  });

  it("rejects model API URLs with embedded credentials", () => {
    expect(() =>
      localModelEnvironment(
        settings({
          localModelUrl: "http://user:secret@127.0.0.1:8000/v1",
          localModelId: "example",
        }),
        {},
      ),
    ).toThrow("without credentials");
  });
});
