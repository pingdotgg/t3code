import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { ProviderModelPicker } from "./ProviderModelPicker";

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

function DockedPicker() {
  const [model, setModel] = useState("original");
  return (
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
      effortColumn={<div>Effort</div>}
      onInstanceModelChange={(_, selected) => setModel(selected)}
    />
  );
}

it("keeps a docked picker mounted between opens and resets it", async () => {
  await using screen = await render(<DockedPicker />);
  expect(document.querySelector("[data-model-picker-content]")).toBeNull();
  const previousOverflow = document.body.style.overflow;

  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  const firstInput = search.element();
  await search.fill("Target");
  await userEvent.keyboard("{Escape}");

  await expect.element(search).not.toBeVisible();
  expect(document.body.style.overflow).toBe(previousOverflow);
  expect(isModelPickerOpen()).toBe(false);

  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toHaveFocus();
  expect(search.element()).toBe(firstInput);
  await expect.element(search).toHaveValue("");
});

it("forgets the highlighted model when a docked picker closes", async () => {
  await using screen = await render(<DockedPicker />);
  const trigger = screen.getByRole("button", { name: "Choose model" });
  await trigger.click();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect
    .element(page.getByRole("option", { name: /Target model/ }))
    .toHaveAttribute("data-highlighted");
  await userEvent.keyboard("{Escape}");

  await trigger.click();
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(page.getByRole("option", { name: /Original model/ }))
    .toHaveAttribute("aria-selected", "true");
});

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
