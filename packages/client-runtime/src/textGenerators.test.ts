import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import type { ProvidersEnvironment } from "./providersMatrix.ts";
import { addTextGenerator, nextTextGeneratorId } from "./textGenerators.ts";

describe("nextTextGeneratorId", () => {
  it("skips ids that would make a selection name another target", () => {
    const settings = {
      providerInstances: {
        [ProviderInstanceId.make("openai")]: { driver: ProviderDriverKind.make("codex") },
      },
      textGenerators: {
        [ProviderInstanceId.make("openai-2")]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const providers = [{ instanceId: ProviderInstanceId.make("openai-3") }];

    expect(nextTextGeneratorId("openai", settings, providers)).toBe("openai-4");
    // A driver's default instance id is taken even before it has a snapshot or config.
    expect(nextTextGeneratorId("cursor", settings, [])).toBe("cursor-2");
    expect(nextTextGeneratorId("openrouter", settings, providers)).toBe("openrouter");
  });
});

it("moves to the next id when another client added a generator under the first", async () => {
  const generator = {
    kind: "openaiCompatible" as const,
    baseUrl: "https://api.openai.com/v1",
    apiKey: "mine",
    enabled: true,
  };
  const config = { environment: { capabilities: { textGeneratorAdds: true } } };
  const written: unknown[] = [];
  const { id, result } = await addTextGenerator(
    {
      environmentId: EnvironmentId.make("a"),
      config: config as unknown as ProvidersEnvironment["config"],
      providers: [],
    },
    "openai",
    generator,
    {
      // The other client's generator hasn't reached this one's settings.
      settings: () => ({ providerInstances: {}, textGenerators: {} }),
      update: async (_, { textGenerators }) => {
        written.push(textGenerators);
        return "openai" in textGenerators
          ? AsyncResult.fail(
              new ServerSettingsError({
                settingsPath: "settings.json",
                operation: "create-text-generator",
              }),
            )
          : AsyncResult.success(null);
      },
    },
  );
  expect([id, result._tag]).toEqual(["openai-2", "Success"]);
  expect(written).toEqual([{ openai: { add: generator } }, { "openai-2": { add: generator } }]);
});
