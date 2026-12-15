import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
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
import { ComposerEffortSection, describeComposerEffort } from "./ComposerModelEffort";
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
  {
    slug: "fusion-lite",
    name: "Fusion Lite",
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
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
  model = "fusion",
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model,
    modelOptions,
    onModelOptionsChange,
  };
}

function EffortSection() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortSection traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<EffortSection />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const slider = screen.getByRole("slider", { name: "Thinking" });
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  await userEvent.tab();
  await expect.element(slider).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");

  await userEvent.tab();
  await userEvent.keyboard("{ArrowDown}");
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

it("lets a level be picked again after the value is restored from outside", async () => {
  function RestorableEffort() {
    const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
    const traits = traitsInput(options, (next) => setOptions(next ?? []));
    return (
      <>
        <ComposerEffortSection traits={traits} />
        <button type="button" onClick={() => setOptions([])}>
          Restore
        </button>
      </>
    );
  }
  await using screen = await render(<RestorableEffort />, { router: false });
  const slider = screen.getByRole("slider", { name: "Thinking" });
  await userEvent.tab();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  await userEvent.click(screen.getByRole("button", { name: "Restore" }));
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  slider.element().focus();
  await expect.element(slider).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
});

it("resets pending slider picks when switching between models", async () => {
  function SwitchableEffort() {
    const [model, setModel] = useState("fusion");
    const [optionsByModel, setOptionsByModel] = useState<
      Record<string, ReadonlyArray<ProviderOptionSelection>>
    >({ fusion: [], "fusion-lite": [] });
    const traits = traitsInput(
      optionsByModel[model] ?? [],
      (next) => {
        if (model === "fusion-lite") {
          setOptionsByModel((prev) => ({ ...prev, [model]: next ?? [] }));
        }
      },
      model,
    );
    return (
      <>
        <ComposerEffortSection traits={traits} />
        <button type="button" onClick={() => setModel("fusion-lite")}>
          Switch model
        </button>
      </>
    );
  }
  await using screen = await render(<SwitchableEffort />, { router: false });
  const slider = screen.getByRole("slider", { name: "Thinking" });
  await userEvent.tab();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  await userEvent.click(screen.getByRole("button", { name: "Switch model" }));
  const switchedSlider = screen.getByRole("slider", { name: "Thinking" });
  await expect.element(switchedSlider).toHaveAttribute("aria-valuetext", "Medium");
  switchedSlider.element().focus();
  await expect.element(switchedSlider).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(switchedSlider).toHaveAttribute("aria-valuetext", "High");
});

it("moves between option rows with arrow keys in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <EffortSection />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const sessionMode = popoutWindow.document.querySelector<HTMLButtonElement>(
    "[data-effort-row]:not([data-effort-level])",
  );
  if (sessionMode === null) throw new Error("expected Session Mode row button");
  sessionMode.focus();
  expect(popoutWindow.document.activeElement).toBe(sessionMode);

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Speed");

  await press("ArrowUp");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Session Mode");
});
