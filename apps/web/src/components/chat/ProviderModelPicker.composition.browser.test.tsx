import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

import { ComposerModelPicker } from "./ComposerFooterControls";
import type { MultiModelSendMode } from "./chatViewSend";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const instanceEntries = deriveProviderInstanceEntries([
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T19:00:00.000Z",
    models: [
      { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra", isCustom: false, capabilities: null },
      { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T19:00:00.000Z",
    models: [
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
]);

function MultiSelectPickerHarness() {
  const [selected, setSelected] = useState<ModelSelection>({
    instanceId: codexId,
    model: "gpt-6.3-astra",
  });
  const [multiple, setMultiple] = useState<ReadonlyArray<ModelSelection> | null>(null);
  const [mode, setMode] = useState<MultiModelSendMode>("compare");

  return (
    <>
      <output aria-label="Survivor">{multiple?.length === 1 ? multiple[0]?.model : ""}</output>
      <output aria-label="Selected count">{multiple?.length ?? 1}</output>
      <output aria-label="Team mode">{mode}</output>
      <ComposerModelPicker
        environmentId={null}
        activeInstanceId={selected.instanceId}
        model={selected.model}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={
          new Map([
            [
              codexId,
              [
                { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
                { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
              ],
            ],
            [claudeId, [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }]],
          ])
        }
        serverRoster={mode === "team"}
        multipleModelsEnabled
        multipleModelSelections={multiple}
        onMultipleModelSelectionsChange={setMultiple}
        multiModelMode={mode}
        onMultiModelModeChange={setMode}
        teamDisabledReason={null}
        compareDisabledReason={null}
        selectedModelSelection={selected}
        onProviderModelSelect={(instanceId, model) => setSelected({ instanceId, model })}
        triggerAriaLabel="Choose model"
      />
    </>
  );
}

it("lets users select equal peers with no Lead badge and toggle Team vs Compare", async () => {
  await using _screen = await render(<MultiSelectPickerHarness />);
  await page.getByRole("button", { name: "Choose model" }).click();

  await page.getByRole("button", { name: "Add GPT-6.2 Sol to team" }).click();

  await expect.element(page.getByRole("group", { name: "Multi-agent mode" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Compare" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByLabelText("Selected count")).toHaveTextContent("2");
  await expect.element(page.getByText("Lead", { exact: true })).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Team" }).click();
  await expect.element(page.getByLabelText("Team mode")).toHaveTextContent("team");
  await page.getByRole("button", { name: "Remove GPT-6.3 Astra from team", exact: true }).click();
  await expect.element(page.getByLabelText("Survivor")).toHaveTextContent("gpt-6.2-sol");
});
