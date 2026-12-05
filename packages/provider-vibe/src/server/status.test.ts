import { describe, expect, it } from "@effect/vitest";

import type { ConfigView } from "@t3tools/vibe-app-server/client";

import { vibeModelsFromConfig } from "./status.ts";
import { vibeTurnFailure } from "./adapter.ts";

describe("vibeModelsFromConfig", () => {
  it("maps the default model and its advertised thinking levels", () => {
    const config = {
      defaultModelAlias: "mistral-large-4-0-3",
      models: [
        {
          name: "mistral-large-4-0",
          alias: "mistral-large-4-0-3",
          displayName: "Mistral Large 4",
          thinkingLevels: ["low", "medium", "high"],
          thinking: "high",
        },
        { name: "devstral-small", alias: "devstral-small-2", displayName: "Devstral Small" },
      ],
    } as unknown as ConfigView;
    const models = vibeModelsFromConfig(config);
    expect(models.map((m) => m.slug)).toEqual(["mistral-large-4-0-3", "devstral-small-2"]);
    expect(models[0]?.isDefault).toBe(true);
    expect(models[0]?.name).toBe("Mistral Large 4");
    expect(models[1]?.isDefault).toBeUndefined();
    expect(models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      type: "select",
      options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    });
    expect(models[1]?.capabilities?.optionDescriptors).toEqual([]);
  });

  it("falls back when the server lists no models", () => {
    const models = vibeModelsFromConfig({ models: [] } as unknown as ConfigView);
    expect(models.length).toBeGreaterThan(0);
    expect(models.some((m) => m.isDefault === true)).toBe(true);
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
