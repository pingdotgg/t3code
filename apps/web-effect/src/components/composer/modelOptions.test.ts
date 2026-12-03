import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import type { ComposerCatalog } from "../../domain/composer/composerSchemas.ts";
import { describeEffort, withUnavailableSelection } from "./modelOptions.ts";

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
