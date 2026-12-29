import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { createModelCapabilities, createModelSelection } from "@t3tools/shared/model";
import { useState } from "react";
import { createPortal } from "react-dom";
import { createStore } from "zustand";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { DraftId } from "../../composerDraftStore";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { ComposerEffortColumn, describeComposerEffort } from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";
import { rememberedModelOptions } from "./useComposerSelection";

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

const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");
const reasoningModel = (slug: string, name: string, levels: ReadonlyArray<string>) => ({
  slug,
  name,
  isCustom: false,
  capabilities: createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        role: "reasoning",
        options: levels.map((label) => ({ id: label.toLowerCase(), label })),
      },
    ],
  }),
});
const providerModels = [
  reasoningModel("first", "First model", ["Low", "High"]),
  reasoningModel("second", "Second model", ["Low", "High", "Ultra"]),
];
const first = createModelSelection(codexInstanceId, "first", [
  { id: "reasoningEffort", value: "high" },
]);
const second = createModelSelection(codexInstanceId, "second", [
  { id: "reasoningEffort", value: "ultra" },
]);
const environmentId = EnvironmentId.make("environment");

function MultipleModelsBar({ effortDisplay = "label" }: { effortDisplay?: EffortDisplay }) {
  const [selections, setSelections] = useState<ReadonlyArray<ModelSelection> | null>([
    first,
    second,
  ]);
  const [modelPickerOpen] = useState(() => createStore(() => false));
  return (
    <ComposerControlsBar
      environmentId={environmentId}
      workspaceCwd={null}
      routeKind="draft"
      routeThreadRef={{ environmentId, threadId: ThreadId.make("thread") }}
      draftId={DraftId.make("draft")}
      selectedProvider={codexDriver}
      selectedInstanceId={codexInstanceId}
      selectedModel="first"
      selectedProviderModels={providerModels}
      composerModelOptions={{ [codexInstanceId]: first.options }}
      reportedModelSelection={null}
      promptUltrathink="none"
      onPromptEdit={() => {}}
      effortDisplay={effortDisplay}
      permissionsShownInStrip
      compatibleRuntimeMode="full-access"
      defaultRuntimeMode="full-access"
      compatibleRuntimeModeOptions={[]}
      handleRuntimeModeChange={() => {}}
      composerControlsCollapsed={false}
      composerControlsHidden={false}
      restingHiddenBlockCount={0}
      iconOnlyBlockCount={0}
      showProviderUnavailable={false}
      providerSetupInstanceId={undefined}
      onOpenProviderSetup={() => {}}
      onAddProvider={undefined}
      providerCatalogPending={false}
      isSendBusy={false}
      multipleModelsEnabled
      multipleModelSelections={selections}
      onMultipleModelSelectionsChange={setSelections}
      selectedModelSelection={first}
      onProviderModelSelect={() => {}}
      activeThreadModelSelection={undefined}
      selectedModelForPickerWithCustomFallback="first"
      lockedProvider={null}
      lockedContinuationGroupKey={null}
      providerInstanceEntries={deriveProviderInstanceEntries([
        {
          instanceId: codexInstanceId,
          driver: codexDriver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: providerModels,
          slashCommands: [],
          skills: [],
        },
      ])}
      keybindings={[]}
      modelOptionsByInstance={new Map([[codexInstanceId, providerModels]])}
      terminalOpen={false}
      modelPickerOpen={modelPickerOpen}
      modelPickerIconClassName={undefined}
      getModelDisabledReason={() => null}
    />
  );
}

it("shows the effort of every model a new thread is sent to", async () => {
  await using screen = await render(<MultipleModelsBar />);

  await screen.getByRole("button", { name: /First model, Second model/ }).click();
  await expect.element(page.getByRole("dialog", { name: "Choose model" })).toBeVisible();
  await expect
    .element(page.getByText("Ultra", { exact: true }).first(), { timeout: 2000 })
    .toBeVisible();
});

it("changes one selected model's effort and leaves the others alone", async () => {
  await using screen = await render(<MultipleModelsBar />);
  const trigger = screen.getByRole("button", { name: /First model, Second model/ });
  await expect.element(trigger).toHaveTextContent("First model High, Second model Ultra");

  await trigger.click();
  const firstLevels = page.getByRole("group", { name: "First model" });
  const secondLevels = page.getByRole("group", { name: "Second model" });
  await expect.element(firstLevels.getByRole("radio", { name: "Ultra" })).not.toBeInTheDocument();
  await secondLevels.getByRole("radio", { name: "Low" }).click();

  await expect.element(trigger).toHaveTextContent("First model High, Second model Low");
  await expect.element(firstLevels.getByRole("radio", { name: "High" })).toBeChecked();
  // Picking the model alone again starts from these options.
  expect(rememberedModelOptions(codexInstanceId, "second")).toEqual([
    { id: "reasoningEffort", value: "low" },
  ]);
});

it("draws a selected model's effort as bars beside its name when the setting asks for bars", async () => {
  await using screen = await render(<MultipleModelsBar effortDisplay="bars" />);
  const trigger = screen.getByRole("button", { name: /First model High, Second model Ultra/ });
  // Ultra is a named level, which stays a word in either setting.
  await expect.element(trigger).toHaveTextContent("First model , Second model Ultra");
  expect(trigger.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
});
