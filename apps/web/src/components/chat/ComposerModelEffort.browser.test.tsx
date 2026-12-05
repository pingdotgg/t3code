import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerEffortColumn, describeComposerEffort } from "./ComposerModelEffort";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { TraitsSelectionInput } from "./TraitsPicker";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

it("focuses a reasoning level by its first letter without selecting it", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("l");
  await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  await expect
    .element(screen.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");
  for (const key of ["{Control>}h{/Control}", "{Meta>}h{/Meta}", "{Alt>}h{/Alt}", "{Delete}"]) {
    await userEvent.keyboard(key);
    await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  }
  await userEvent.keyboard("H");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  // Wraps past the last level back to the first match.
  await userEvent.keyboard("m");
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("h{Enter}");
  await expect
    .element(screen.getByRole("radio", { name: "High" }))
    .toHaveAttribute("aria-checked", "true");
});

it("closes an open option side menu when a model jump shortcut moves focus to effort", async () => {
  const instanceId = ProviderInstanceId.make("devin");
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models,
      slashCommands: [],
      skills: [],
    },
  ]);
  const modelOptions = new Map(entries.map((entry) => [entry.instanceId, entry.models]));
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+1", command: "modelPicker.jump.1", when: "modelPickerOpen" },
  ]);

  function Picker() {
    const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
    const traits = traitsInput(options, (next) => setOptions(next ?? []));
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model="fusion"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptions}
        keybindings={keybindings}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={() => {}}
        effortColumn={<ComposerEffortColumn traits={traits} />}
      />
    );
  }

  await using screen = await render(<Picker />);
  await userEvent.click(screen.getByRole("button", { name: "Choose model" }));
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();

  const sessionMode = page.getByRole("button", { name: "Session Mode: Bypass Permissions" });
  await userEvent.click(sessionMode);
  const bypass = page.getByRole("menuitemradio", { name: "Bypass Permissions" });
  await expect.element(bypass).toHaveFocus();

  await userEvent.keyboard("{ArrowUp}");
  await expect.element(page.getByRole("menuitemradio", { name: "Plan" })).toHaveFocus();

  await userEvent.click(sessionMode);
  await expect.element(bypass).not.toBeInTheDocument();

  await userEvent.click(sessionMode);
  await expect.element(bypass).toHaveFocus();

  await userEvent.tab();
  await expect.element(bypass).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();

  await userEvent.click(sessionMode);
  await expect.element(bypass).toHaveFocus();

  await userEvent.keyboard("{Control>}1{/Control}");
  await expect.element(bypass).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();
});

it("shows a picker row's full model and sub-provider, names its instance and slug on hover, and a clipped docked model", async () => {
  // Wide enough for the side-by-side layout, where the effort column is narrow.
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const instanceId = ProviderInstanceId.make("devin");
  const subProvider = "Cognition Labs Research Preview";
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: models.map((model) => ({ ...model, subProvider })),
      slashCommands: [],
      skills: [],
    },
  ]);

  function Picker() {
    const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model="fusion"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={() => {}}
        effortColumn={
          <ComposerEffortColumn traits={traitsInput(options, (next) => setOptions(next ?? []))} />
        }
      />
    );
  }

  await using screen = await render(<Picker />);
  await userEvent.click(screen.getByRole("button", { name: "Choose model" }));
  const row = page.getByRole("option", { name: /Fusion/ });
  // Neither the long name nor its sub-provider is cut off beside the sidebar and effort column.
  const name = Array.from(row.element().querySelectorAll("div")).find(
    (element) => element.firstChild?.textContent === models[0]!.name,
  )!;
  for (const element of [name, row.getByText(subProvider, { exact: true }).element()]) {
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
  }
  // The row's details name the instance and slug, which the row itself never shows.
  await userEvent.hover(row.getByText(subProvider, { exact: true }));
  await expect.element(page.getByText(`Devin · ${subProvider}`, { exact: true })).toBeVisible();
  await expect.element(page.getByText("fusion", { exact: true })).toBeVisible();
  // The docked header next to the effort label is narrow enough to clip this name.
  const header = document.querySelector<HTMLElement>("[data-model-picker-effort] span.truncate")!;
  await userEvent.hover(header);
  expect(header.textContent).toMatch(/^Fusion/);
  expect(header.title).toBe(header.textContent);
});
