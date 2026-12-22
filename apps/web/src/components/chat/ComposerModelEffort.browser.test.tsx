import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";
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

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");

const claudeModels: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    shortName: "Opus 5.5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          role: "reasoning",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        { id: "fastMode", label: "Fast", type: "boolean", currentValue: false },
        { id: "ultracode", label: "Ultracode", type: "boolean", currentValue: false },
      ],
    }),
  },
];

const antigravityModels: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
  },
];

const dockedInstanceEntries = deriveProviderInstanceEntries([
  {
    instanceId: claudeInstanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: claudeModels,
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: antigravityInstanceId,
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: antigravityModels,
    slashCommands: [],
    skills: [],
  },
]);

const dockedModelOptionsByInstance = new Map([
  [claudeInstanceId, claudeModels],
  [antigravityInstanceId, antigravityModels],
]);

const permissionOptions = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));

function DockedPicker({ switched = false }: { switched?: boolean }) {
  const [pickedInstance, setInstanceId] = useState(claudeInstanceId);
  const [pickedModel, setModel] = useState("claude-opus-5-5");
  const instanceId = switched ? antigravityInstanceId : pickedInstance;
  const model = switched ? "gemini-4-neon" : pickedModel;
  const [optionsByInstance, setOptionsByInstance] = useState<
    Partial<Record<ProviderInstanceId, ReadonlyArray<ProviderOptionSelection>>>
  >({});
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>("full-access");
  const provider =
    instanceId === claudeInstanceId
      ? ProviderDriverKind.make("claudeAgent")
      : ProviderDriverKind.make("antigravity");
  const providerModels = instanceId === claudeInstanceId ? claudeModels : antigravityModels;
  const traits: TraitsSelectionInput = {
    provider,
    instanceId,
    models: providerModels,
    model,
    modelOptions: optionsByInstance[instanceId] ?? [],
    onModelOptionsChange: (next) =>
      setOptionsByInstance((current) => ({ ...current, [instanceId]: next ?? [] })),
  };
  return (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model={model}
      lockedProvider={null}
      instanceEntries={dockedInstanceEntries}
      modelOptionsByInstance={dockedModelOptionsByInstance}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={(nextInstanceId, nextModel) => {
        setInstanceId(nextInstanceId);
        setModel(nextModel);
      }}
      effortColumn={<ComposerEffortColumn traits={traits} />}
      footer={
        <ComposerPickerFooter
          traits={traits}
          runtimeMode={runtimeMode}
          runtimeModeOptions={permissionOptions}
          onRuntimeModeChange={setRuntimeMode}
        />
      }
    />
  );
}

it("hides the active model's effort and speed controls when browsing another provider tab", async () => {
  await using screen = await render(<DockedPicker />);
  await userEvent.click(screen.getByRole("button", { name: "Choose model" }));

  const reasoningLevels = page.getByRole("radiogroup", { name: "Reasoning" });
  await expect.element(reasoningLevels.getByRole("radio", { name: "High" })).toBeVisible();
  await expect.element(page.getByRole("radio", { name: "Fast" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Ultracode" })).toBeVisible();

  // Another client can change the active model while the original tab is still mounted.
  await screen.rerender(<DockedPicker switched />);
  await expect.element(page.getByRole("option", { name: /Opus 5.5/ })).toBeVisible();
  await expect.element(page.getByText("Choose a model")).toBeVisible();
  await expect.element(page.getByRole("radiogroup", { name: "Thinking" })).not.toBeInTheDocument();
  await screen.rerender(<DockedPicker />);
  await expect.element(reasoningLevels).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Antigravity" }));
  await expect.element(page.getByText("Choose a model")).toBeVisible();
  await expect.element(reasoningLevels).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Fast" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Ultracode" })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Permissions: Full access" }))
    .toBeVisible();

  // Searching spans all providers, so the active model's controls return until search is cleared.
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Opus");
  await expect.element(reasoningLevels.getByRole("radio", { name: "High" })).toBeVisible();
  await search.fill("");
  await expect.element(page.getByText("Choose a model")).toBeVisible();

  // Picking a model on the viewed tab restores the effort column for that model.
  await userEvent.click(page.getByRole("option", { name: /Gemini 4 Neon/ }));
  const thinkingLevels = page.getByRole("radiogroup", { name: "Thinking" });
  const high = thinkingLevels.getByRole("radio", { name: "High" });
  await expect.element(high).toBeVisible();
  await userEvent.click(high);
  await expect.element(high).toHaveAttribute("aria-checked", "true");

  // Switching to Claude without picking a Claude model hides Gemini's effort levels again.
  await userEvent.click(page.getByRole("button", { name: "Claude" }));
  await expect.element(page.getByText("Choose a model")).toBeVisible();
  await expect.element(thinkingLevels).not.toBeInTheDocument();

  // Reopening resets the browsed tab so the active model's effort levels show right away.
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Choose model" }));
  await expect.element(thinkingLevels.getByRole("radio", { name: /Medium/ })).toBeVisible();
  await expect.element(high).toHaveAttribute("aria-checked", "true");
});

it("moves between effort and option rows with arrow keys in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <Column />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const medium = popoutWindow.document.querySelector<HTMLButtonElement>(
    '[role="radio"][aria-checked="true"]',
  );
  if (medium === null) throw new Error("expected checked Medium radio");
  medium.focus();
  expect(popoutWindow.document.activeElement).toBe(medium);

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Session Mode");

  await press("ArrowUp");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");
});
