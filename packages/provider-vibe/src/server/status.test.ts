import { describe, expect, it } from "@effect/vitest";

import type { ConfigView } from "@t3tools/vibe-app-server/client";

import { vibeModelsFromConfig } from "./status.ts";
import { vibeTurnFailure } from "./adapter.ts";

describe("vibeModelsFromConfig", () => {
  it("maps the default model and its advertised thinking levels", () => {
    const config = {
      defaultModelAlias: "test-primary-latest",
      models: [
        {
          name: "test-primary",
          alias: "test-primary-latest",
          displayName: "Primary Model",
          thinkingLevels: ["low", "medium", "high"],
          thinking: "high",
        },
        { name: "test-secondary", alias: "test-secondary-latest", displayName: "Secondary Model" },
        { name: "test-upsell", requires: { kind: "higher_plan" } },
      ],
    } satisfies ConfigView;
    const models = vibeModelsFromConfig(config);
    expect(models.map((m) => m.slug)).toEqual(["test-primary-latest", "test-secondary-latest"]);
    expect(models[0]?.isDefault).toBe(true);
    expect(models[0]?.name).toBe("Primary Model");
    expect(models[1]?.isDefault).toBeUndefined();
    expect(models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      type: "select",
      options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    });
    expect(models[1]?.capabilities?.optionDescriptors).toEqual([]);
  });

  it("falls back when the server lists no models", () => {
    const models = vibeModelsFromConfig({ models: [] });
    expect(models.length).toBeGreaterThan(0);
    expect(models.some((m) => m.isDefault === true)).toBe(true);
    expect(
      vibeModelsFromConfig({
        models: [{ name: "mistral-medium-3.5", requires: { kind: "higher_plan" } }],
      }),
    ).toEqual([]);
  });
});

describe("vibeTurnFailure", () => {
  it("classifies Vibe's rate-limit code as usage_limit", () => {
    expect(vibeTurnFailure({ code: "rate_limit", message: "raw provider error" })).toMatchObject({
      class: "usage_limit",
      code: "rate_limit",
      message: "Vibe usage limit reached.",
    });
  });

  it("classifies other errors as provider_error", () => {
    const failure = vibeTurnFailure({ code: -32603, message: "boom" });
    expect(failure?.class).toBe("provider_error");
    expect(failure?.message).toBe("Vibe turn failed.");
    expect(
      vibeTurnFailure({ code: "model_stream_failed", details: { httpStatus: 503 } })?.message,
    ).toBe("Mistral's API is unavailable (HTTP 503). Try again later.");
  });

  it("reports a dropped model connection without exposing the raw provider response", () => {
    expect(
      vibeTurnFailure({
        code: "backend_error",
        message: "raw provider error",
        details: { exceptionType: "RemoteProtocolError" },
      }),
    ).toMatchObject({
      class: "transport_error",
      message: "Vibe lost its connection to the model. Check the connection and try again.",
    });
  });
});
