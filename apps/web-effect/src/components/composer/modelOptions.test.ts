import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import type { ComposerCatalog } from "../../domain/composer/composerSchemas.ts";
import {
  currentDescriptors,
  describeEffort,
  explicitSelections,
  lockedOut,
  withProviderLock,
  withUnavailableSelection,
} from "./modelOptions.ts";

it("names a reasoning switch On or Off on the model trigger, as apps/web", () => {
  const thinking = { id: "thinking", label: "Thinking", type: "boolean" } as const;
  assert.strictEqual(describeEffort([{ ...thinking, currentValue: true }])?.word, "Thinking On");
  assert.strictEqual(describeEffort([{ ...thinking, currentValue: false }])?.word, "Thinking Off");
});

it("keeps a runtime-catalog provider's dropped selection in the picker, marked unavailable", () => {
  const codex = ProviderInstanceId.make("codex");
  const catalog: ComposerCatalog = {
    providers: [
      {
        instanceId: codex,
        driver: "codex",
        displayName: "Codex",
        supportedRuntimeModes: [],
        showInteractionModeToggle: true,
        enabled: true,
        pickerReady: true,
        offersSetup: false,
        statusMessage: "",
        models: [{ slug: "gpt-5", name: "GPT-5", descriptors: [] }],
        skills: [],
        slashCommands: [],
      },
    ],
    freshContextSupported: false,
    multipleModelsSupported: false,
    environmentId: EnvironmentId.make("env-1"),
    serverVersion: null,
    fileAttachmentMaxBytes: null,
  };
  const listed = [{ provider: codex, providerLabel: "Codex", model: "gpt-5", modelLabel: "GPT-5" }];
  const dropped = withUnavailableSelection(listed, catalog, codex, "gpt-4.9");
  assert.strictEqual(dropped.unavailable, "codex::gpt-4.9");
  assert.strictEqual(dropped.options.at(-1)?.modelLabel, "gpt-4.9");
  assert.strictEqual(withUnavailableSelection(listed, catalog, codex, "gpt-5").unavailable, null);
});

it("names Ultrathink on the trigger when the prompt asks for it, as apps/web", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select",
    options: [
      { id: "high", label: "High" },
      { id: "ultrathink", label: "Ultrathink" },
    ],
    currentValue: "high",
    promptInjectedValues: ["ultrathink"],
  } as const;
  assert.strictEqual(describeEffort([effort], undefined, true)?.word, "Ultrathink");
  assert.strictEqual(describeEffort([effort], undefined, false)?.word, "High");
});

it("shows effort as bars when Appearance asks for them, keeping Max's name, as apps/web", () => {
  const effort = (currentValue: string) =>
    ({
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
      currentValue,
    }) as const;
  assert.deepInclude(describeEffort([effort("medium")], undefined, false, "bars"), {
    word: null,
    glyph: { count: 3, filled: 2 },
  });
  assert.deepInclude(describeEffort([effort("max")], undefined, false, "bars"), {
    word: "Max",
    glyph: null,
  });
  assert.deepInclude(describeEffort([effort("medium")]), { word: "Medium", glyph: null });
});

it("a thread locked to its provider lists its driver's models, other instances disabled", () => {
  const provider = (id: string, driver: string) => ({
    instanceId: ProviderInstanceId.make(id),
    driver,
    displayName: id,
    supportedRuntimeModes: [],
    showInteractionModeToggle: true,
    enabled: true,
    pickerReady: true,
    offersSetup: false,
    statusMessage: "",
    models: [],
    skills: [],
    slashCommands: [],
  });
  const catalog: ComposerCatalog = {
    providers: [
      provider("codex", "codex"),
      provider("codex-work", "codex"),
      provider("claude", "claudeAgent"),
    ],
    freshContextSupported: false,
    multipleModelsSupported: false,
    environmentId: EnvironmentId.make("env-1"),
    serverVersion: null,
    fileAttachmentMaxBytes: null,
  };
  const row = (id: string) => ({
    provider: ProviderInstanceId.make(id),
    providerLabel: id,
    model: "m",
    modelLabel: "M",
  });
  const locked = ProviderInstanceId.make("codex");
  const listed = withProviderLock(
    [row("codex"), row("codex-work"), row("claude")],
    catalog,
    locked,
  );
  assert.deepStrictEqual(
    listed.map((entry) => entry.provider),
    ["codex", "codex-work"],
  );
  assert.deepStrictEqual(
    listed.map((entry) => lockedOut(entry, locked)),
    [false, true],
  );
});

const agentModel = (options: ReadonlyArray<{ id: string; isDefault?: true }>) => ({
  slug: "synthetic-model",
  name: "Synthetic",
  descriptors: [
    {
      id: "agent",
      label: "Agent",
      type: "select" as const,
      options: options.map((option) => ({ ...option, label: option.id })),
      currentValue: "plan",
    },
  ],
});

it("the agent picker hides a plan agent without picking another in its place, as apps/web (#51475)", () => {
  const model = agentModel([{ id: "plan", isDefault: true }, { id: "reviewer" }, { id: "writer" }]);
  const [agent] = currentDescriptors(model, []);
  assert.deepStrictEqual(agent?.type === "select" ? agent.options.map((option) => option.id) : [], [
    "reviewer",
    "writer",
  ]);
  assert.isUndefined(agent?.currentValue);
  assert.deepStrictEqual(explicitSelections(model, [{ id: "agent", value: "plan" }]), []);

  const withDefault = agentModel([
    { id: "plan" },
    { id: "reviewer" },
    { id: "writer", isDefault: true },
  ]);
  assert.strictEqual(currentDescriptors(withDefault, [])[0]?.currentValue, "writer");
});
