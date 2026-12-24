import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  buildTextGeneratorRows,
  nextTextGeneratorId,
  saveTextGenerator,
  textGeneratorBrand,
  textGeneratorForm,
} from "./textGenerators.ts";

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

describe("textGeneratorBrand", () => {
  it.each([
    ["anthropic", "https://proxy.example/v1", "anthropic"],
    ["openaiCompatible", "https://openrouter.ai/api/v1", "openrouter"],
    ["openaiCompatible", "https://api.openai.com/v1", "openai"],
    ["openaiCompatible", "http://localhost:11434/v1", "ollama"],
    ["openaiCompatible", "http://localhost:1234/v1", "openaiCompatible"],
  ] as const)("%s at %s shows the %s icon", (kind, baseUrl, brand) => {
    expect(textGeneratorBrand({ kind, baseUrl })).toBe(brand);
  });
});

describe("saveTextGenerator", () => {
  const id = ProviderInstanceId.make("openai");
  const saved = {
    kind: "openaiCompatible" as const,
    baseUrl: "https://api.openai.com/v1",
    apiKey: "saved-key-marker",
    enabled: false,
  };
  const environment = (name: string, textGeneratorUpdates: boolean) =>
    ({
      environmentId: EnvironmentId.make(name),
      label: name,
      machine: "server",
      online: true,
      canManage: true,
      providers: [],
      config: {
        environment: { label: name, capabilities: { textGeneratorUpdates } },
        settings: { providerInstances: {}, textGenerators: { [id]: saved } },
      },
    }) as unknown as ProvidersEnvironment;
  const edit = (environments: ReadonlyArray<ProvidersEnvironment>, removedDuringCheck = false) => {
    let textGenerators = { [id]: saved } as ServerSettings["textGenerators"];
    const update = vi.fn(async () => AsyncResult.success(undefined));
    const rereadModels = vi.fn();
    const outcome = saveTextGenerator(
      environments,
      textGeneratorForm(environments, buildTextGeneratorRows(environments)[0]!),
      { ...saved, label: "Work", apiKey: "", enabled: true },
      {
        settings: () => ({ providerInstances: {}, textGenerators }),
        update,
        listModels: async () => {
          if (removedDuringCheck) textGenerators = {};
          return AsyncResult.success({ models: [] });
        },
        rereadModels,
      },
    );
    return { outcome, update, rereadModels };
  };

  it("keeps the saved key and the switch, and asks for the models again", async () => {
    const current = environment("current", true);
    const older = environment("older", false);
    const { outcome, update, rereadModels } = edit([current, older]);

    expect((await outcome).outcome).toMatchObject({ saved: [current, older], failed: [] });
    const next = { ...saved, label: "Work" };
    expect(update.mock.calls).toEqual([
      [current.environmentId, { textGenerators: { [id]: { update: next } } }],
      [older.environmentId, { textGenerators: { [id]: next } }],
    ]);
    expect(rereadModels).toHaveBeenCalledTimes(2);
  });

  it("doesn't bring back one that was removed during the check", async () => {
    const { outcome, update } = edit([environment("current", true)], true);

    expect((await outcome).outcome.failed).toMatchObject([{ refused: true }]);
    expect(update).not.toHaveBeenCalled();
  });
});
