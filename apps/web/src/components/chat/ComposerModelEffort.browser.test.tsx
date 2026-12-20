import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import { translateUi } from "@t3tools/shared/uiLocale";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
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
        { id: "fastMode", label: "Fast Mode", type: "boolean", currentValue: false },
        { id: "ultracode", label: "Ultracode", type: "boolean", currentValue: false },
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

function Column({ supportsUltracode = true }: { supportsUltracode?: boolean }) {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  if (!supportsUltracode) {
    traits.models = models.map((model) => ({
      ...model,
      capabilities: createModelCapabilities({
        optionDescriptors: (model.capabilities?.optionDescriptors ?? []).filter(
          (descriptor) => descriptor.id !== "ultracode",
        ),
      }),
    }));
  }
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <ComposerPickerFooter traits={traits} />
      <p role="status" data-options={JSON.stringify(options)}>
        {describeComposerEffort(traits, "bars", "sm").suffix}
      </p>
    </>
  );
}

it("keeps all six Codex reasoning levels selectable in a narrow picker", async () => {
  function CodexColumn() {
    const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
    const traits: TraitsSelectionInput = {
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-astra",
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "GPT-6.2-Astra",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                currentValue: "xhigh",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra High" },
                  { id: "max", label: "Max" },
                  { id: "ultra", label: "Ultra" },
                ],
              },
            ],
          }),
        },
      ],
      modelOptions: options,
      onModelOptionsChange: (next) => setOptions(next ?? []),
    };
    return (
      <div className="w-80">
        <ComposerEffortColumn traits={traits} />
        <p role="status" data-options={JSON.stringify(options)}>
          {describeComposerEffort(traits, "label", "sm").suffix}
        </p>
      </div>
    );
  }

  await using screen = await render(<CodexColumn />, { router: false }); // no routes involved
  const group = screen.getByRole("radiogroup", { name: "Reasoning" });
  const status = screen.getByRole("status");
  await expect.element(group.getByRole("radio")).toHaveLength(6);
  await expect.element(screen.getByRole("radio", { name: "xhigh", exact: true })).toBeChecked();
  await expect.element(status).toHaveTextContent("xhigh");

  const box = group.element().getBoundingClientRect();
  for (const choice of group.element().querySelectorAll<HTMLElement>('[role="radio"]')) {
    const rect = choice.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(box.left);
    expect(rect.right).toBeLessThanOrEqual(box.right);
    expect(choice.scrollWidth).toBeLessThanOrEqual(choice.clientWidth);
  }

  await screen.getByRole("radio", { name: "xhigh", exact: true }).click();
  await userEvent.keyboard("{End}{Enter}");
  await expect.element(screen.getByRole("radio", { name: "Ultra", exact: true })).toBeChecked();
  await expect.element(status).toHaveTextContent("Ultra");
  expect(JSON.parse(status.element().getAttribute("data-options")!)).toEqual([
    { id: "reasoningEffort", value: "ultra" },
  ]);
  await screen.getByRole("radio", { name: "xhigh", exact: true }).click();
  expect(JSON.parse(status.element().getAttribute("data-options")!)).toEqual([
    { id: "reasoningEffort", value: "xhigh" },
  ]);
});

it("keeps reasoning choices separate from mode and mutually exclusive speed options", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Left and Right walk the choices without picking; Up and Down step over the whole group to the
  // option rows, without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  await expect
    .element(screen.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}{ArrowUp}");
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await expect.element(screen.getByRole("switch", { name: "Ultracode" })).not.toBeInTheDocument();
  const speedGroup = screen.getByRole("radiogroup", { name: "Fast Mode" });
  await expect.element(speedGroup.getByRole("radio")).toHaveLength(3);
  const standard = speedGroup.getByRole("radio", { name: "Standard", exact: true });
  const fast = speedGroup.getByRole("radio", { name: "Fast", exact: true });
  const ultrafast = speedGroup.getByRole("radio", { name: "Ultrafast", exact: true });
  await fast.click();
  await ultrafast.click();
  await expect.element(ultrafast).toHaveAttribute("aria-checked", "true");
  await expect.element(fast).toHaveAttribute("aria-checked", "false");
  expect(JSON.parse(status.element().getAttribute("data-options")!)).toEqual(
    expect.arrayContaining([
      { id: "ultracode", value: true },
      { id: "fastMode", value: false },
      { id: "thought_level", value: "medium" },
      { id: "auto_approve", value: true },
    ]),
  );
  await standard.click();
  await expect.element(standard).toHaveAttribute("aria-checked", "true");
  await expect.element(ultrafast).toHaveAttribute("aria-checked", "false");
  await ultrafast.click();
  await fast.click();
  await expect.element(fast).toHaveAttribute("aria-checked", "true");
  expect(JSON.parse(status.element().getAttribute("data-options")!)).toEqual(
    expect.arrayContaining([
      { id: "ultracode", value: false },
      { id: "fastMode", value: true },
    ]),
  );

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();

  // Clicking a segment selects its level.
  await userEvent.click(screen.getByRole("radio", { name: "Low" }));
  await expect
    .element(screen.getByRole("radio", { name: "Low" }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(screen.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "false");

  // The group does not wrap: Left off its first level and Right off its last stay put.
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  await userEvent.keyboard("{Home}");
  await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();

  await screen.rerender(<Column supportsUltracode={false} />);
  await expect.element(speedGroup.getByRole("radio")).toHaveLength(2);
  await expect.element(ultrafast).not.toBeInTheDocument();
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

  await press("ArrowRight");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");

  await press("ArrowLeft");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Medium");

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Session Mode");

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Speed");

  await press("ArrowUp");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Session Mode");

  await press("ArrowUp");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Medium");
});

it("translates Thinking Level to 推理强度 in Chinese while keeping effort level values untranslated", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  using _restore = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };
  const traits: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-neon",
    models: [
      {
        slug: "gemini-neon",
        name: "Gemini Neon",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking Level",
              type: "select",
              role: "reasoning",
              currentValue: "high",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
                { id: "extra", label: "Extra" },
              ],
            },
          ],
        }),
      },
    ],
    modelOptions: [],
    onModelOptionsChange: () => {},
  };
  const zhTranslate = (text: string) => translateUi("zh-CN", text);
  const effort = describeComposerEffort(traits, "label", "sm", undefined, zhTranslate);

  await using screen = await render(
    <div>
      <ComposerEffortColumn traits={traits} />
      <p role="status">{effort.suffix}</p>
    </div>,
    { router: false },
  );

  const group = screen.getByRole("radiogroup", { name: "推理强度" });
  await expect.element(group.getByRole("radio", { name: "Low", exact: true })).toBeInTheDocument();
  await expect
    .element(group.getByRole("radio", { name: "Medium", exact: true }))
    .toBeInTheDocument();
  await expect.element(group.getByRole("radio", { name: "High", exact: true })).toBeChecked();
  await expect
    .element(group.getByRole("radio", { name: "Extra", exact: true }))
    .toBeInTheDocument();
  await expect.element(screen.getByText("推理强度")).toBeInTheDocument();
  await expect.element(screen.getByRole("status")).toHaveTextContent("High");
  expect(effort.detail).toBe("High");
});
