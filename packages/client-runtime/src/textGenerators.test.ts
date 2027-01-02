import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ServerSettings,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  buildTextGeneratorRows,
  nextTextGeneratorId,
  saveTextGenerator,
  setTextGeneratorEnabled,
  textGeneratorBrand,
  textGeneratorForm,
  textGeneratorView,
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

const id = ProviderInstanceId.make("openai");
const saved = {
  kind: "openaiCompatible" as const,
  baseUrl: "https://api.openai.com/v1",
  apiKey: "saved-key-marker",
  enabled: false,
};
const environment = (
  name: string,
  textGeneratorUpdates: boolean,
  generator: TextGeneratorConfig = saved,
) =>
  ({
    environmentId: EnvironmentId.make(name),
    label: name,
    machine: "server",
    online: true,
    canManage: true,
    providers: [],
    config: {
      environment: { label: name, capabilities: { textGeneratorUpdates } },
      settings: { providerInstances: {}, textGenerators: { [id]: generator } },
    },
  }) as unknown as ProvidersEnvironment;

describe("saveTextGenerator", () => {
  const edit = (
    environments: ReadonlyArray<ProvidersEnvironment>,
    removedDuringCheck = false,
    baseUrl = saved.baseUrl,
  ) => {
    let textGenerators = { [id]: saved } as ServerSettings["textGenerators"];
    const update = vi.fn(async () => AsyncResult.success(undefined));
    const rereadModels = vi.fn();
    const outcome = saveTextGenerator(
      environments,
      textGeneratorForm(environments, buildTextGeneratorRows(environments)[0]!),
      { ...saved, baseUrl, label: "Work", apiKey: "", enabled: true },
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

  it("doesn't send the saved key to a new address", async () => {
    const current = environment("current", true);
    const { outcome, update } = edit([current], false, "https://other.test/v1");

    await outcome;
    expect(update.mock.calls).toMatchObject([
      [current.environmentId, { textGenerators: { [id]: { update: { apiKey: "" } } } }],
    ]);
  });

  it("doesn't bring back one that was removed during the check", async () => {
    const { outcome, update } = edit([environment("current", true)], true);

    expect((await outcome).outcome.failed).toMatchObject([{ refused: true }]);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("textGeneratorView", () => {
  const moved = "https://other.test/v1";
  const custom = { ...saved, baseUrl: "https://own.test/v1" };

  it.each([
    { name: "the same address", baseUrl: custom.baseUrl, storedKey: true, noted: false },
    { name: "a new address", baseUrl: moved, storedKey: false, noted: true },
  ])("says whether the saved key stays with $name", ({ baseUrl, storedKey, noted }) => {
    const environments = [environment("current", true, custom)];
    const form = textGeneratorForm(environments, buildTextGeneratorRows(environments)[0]!);
    const view = textGeneratorView({ ...form, baseUrl }, environments);

    expect(view.storedKey).toBe(storedKey);
    expect(view.keyNote !== null).toBe(noted);
    expect(view.generator).toMatchObject({ baseUrl, apiKey: "" });
  });

  it("asks for another reference when the saved one belongs to the old address", () => {
    const reference = { provider: SecretProviderId.make("work"), reference: "op://Work/Hub/key" };
    const environments = [environment("current", true, { ...custom, apiKey: reference })];
    const form = textGeneratorForm(environments, buildTextGeneratorRows(environments)[0]!);

    expect(textGeneratorView(form, environments).problems.has("key")).toBe(false);
    const view = textGeneratorView({ ...form, baseUrl: moved }, environments);
    expect(view.problems.has("key")).toBe(true);
    expect(view.generator).toBeNull();
  });
});

describe("setTextGeneratorEnabled", () => {
  const cell = buildTextGeneratorRows([environment("current", true)])[0]!.cells[0]!;
  const turnOn = (textGenerators: ServerSettings["textGenerators"]) => {
    const update = vi.fn(async () => AsyncResult.success(undefined));
    const result = setTextGeneratorEnabled(cell, true, {
      settings: () => ({ providerInstances: {}, textGenerators }),
      update,
    });
    return { result, update };
  };

  it("keeps what another client saved since the screen was drawn", async () => {
    const renamed = { ...saved, label: "Renamed elsewhere" };
    const { result, update } = turnOn({ [id]: renamed });

    await result;
    expect(update.mock.calls).toEqual([
      [
        cell.environment.environmentId,
        { textGenerators: { [id]: { update: { ...renamed, enabled: true } } } },
      ],
    ]);
  });

  it("doesn't bring back a removed one", async () => {
    const { result, update } = turnOn({});

    expect(await result).toHaveProperty("refused");
    expect(update).not.toHaveBeenCalled();
  });
});
