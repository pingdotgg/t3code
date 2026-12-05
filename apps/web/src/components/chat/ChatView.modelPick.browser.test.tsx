import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TraitsPicker, type TraitsSelectionInput } from "./TraitsPicker";

// The composer-footer host of these controls is wired outside this file; this exercises the
// picker itself with the same ACP-shaped option descriptors Devin/ZCode/GLM advertise.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          role: "mode",
          currentValue: "bypass",
          options: [
            { id: "plan", label: "Plan" },
            { id: "code", label: "Code" },
            { id: "guarded", label: "Guarded" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Reasoning",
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

function Picker() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions: options,
    onModelOptionsChange: (next) => setOptions(next ?? []),
  };
  return (
    <>
      <div data-traits>
        <TraitsPicker {...traits} />
      </div>
      <output data-testid="selection">{JSON.stringify(options)}</output>
    </>
  );
}

it("renders reasoning and mode as distinct chips and writes the raw mode value", async () => {
  await using screen = await render(<Picker />, { router: false }); // no routes involved

  const mode = screen.getByRole("button", { name: "Mode: Autonomous" });
  const reasoning = screen.getByRole("button", { name: "Reasoning: Medium" });
  await expect.element(mode).toBeInTheDocument();
  await expect.element(reasoning).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: / · / })).not.toBeInTheDocument();

  await userEvent.click(mode);
  await expect.element(page.getByRole("menuitemradio", { name: "Plan" })).toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio", { name: "Edit" })).toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio", { name: "Guarded" })).toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio", { name: "Autonomous" })).toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Bypass Permissions" }))
    .not.toBeInTheDocument();

  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect.element(screen.getByRole("button", { name: "Mode: Plan" })).toBeInTheDocument();
  expect(screen.getByTestId("selection").element().textContent).toContain(
    JSON.stringify({ id: "mode", value: "plan" }),
  );
});

it("keeps the remaining descriptors in one compact overflow menu", async () => {
  await using screen = await render(<Picker />, { router: false });

  await expect
    .element(screen.getByRole("button", { name: "More model options" }))
    .toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "More model options" }));
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio", { name: "Fast" })).toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Auto-approve tools" }))
    .not.toBeInTheDocument();
});
