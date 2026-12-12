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

  it("advertises Inkling 2 Mini effort variants with numeric request values", () => {
    const modelId = "mlx-community/Inkling-2-Mini-4bit";
    const environment = localModelEnvironment(
      settings({ localModelUrl: "http://127.0.0.1:8000/v1", localModelId: modelId }),
      {},
    );
    const config = JSON.parse(environment.OPENCODE_CONFIG_CONTENT ?? "");
    expect(config.providers["t3-local"].models[modelId].variants).toEqual([
      { id: "low", body: { reasoning_effort: 0.2 } },
      { id: "medium", body: { reasoning_effort: 0.7 } },
      { id: "high", body: { reasoning_effort: 0.9 } },
      { id: "xhigh", body: { reasoning_effort: 0.99 } },
    ]);
  });

  it.each([
    ["qwen/example", [{ id: "medium", body: { reasoning_effort: "medium" } }]],
    ["Inkling-2-Mini", []],
  ])("uses explicit OpenCode variants for %s", (modelId, variants) => {
    const environment = localModelEnvironment(
      settings({ localModelUrl: "http://127.0.0.1:8000/v1", localModelId: modelId }),
      {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          providers: { "t3-local": { models: { [modelId]: { variants } } } },
        }),
      },
    );

    const config = JSON.parse(environment.OPENCODE_CONFIG_CONTENT ?? "");
    expect(config.providers["t3-local"].models[modelId].variants).toEqual(variants);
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
