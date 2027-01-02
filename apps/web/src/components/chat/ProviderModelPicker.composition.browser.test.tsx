import "~/index.css";

import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { ModelEsque } from "./providerIconUtils";

const instanceId = ProviderInstanceId.make("codex");
const secondaryInstanceId = ProviderInstanceId.make("claudeAgent");

function Picker({
  keybindings = [],
  additionalModels = [],
  secondaryModels = [],
  onToggleModel,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  additionalModels?: readonly ModelEsque[];
  secondaryModels?: readonly ModelEsque[];
  onToggleModel?: (instance: ProviderInstanceId, model: string) => void;
}) {
  const [model, setModel] = useState("original");
  const instanceIds = secondaryModels.length > 0 ? [instanceId, secondaryInstanceId] : [instanceId];
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries(
          instanceIds.map((id) => ({
            instanceId: id,
            driver: ProviderDriverKind.make(id),
            ...(id === secondaryInstanceId ? { displayName: "Secondary provider" } : {}),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          })),
        )}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
                ...additionalModels,
              ],
            ],
            [secondaryInstanceId, secondaryModels],
          ])
        }
        settingLabel="Fallback model"
        {...(onToggleModel ? { onToggleModel } : {})}
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition, modified and repeated keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [
    { isComposing: true },
    { keyCode: 229 },
    { ctrlKey: true },
    { repeat: true },
  ]) {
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
  await page.getByRole("button", { name: "Fallback model: Target model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("keeps the active option in view across reopening, searching, and switching providers", async () => {
  const additionalModels = Array.from({ length: 60 }, (_, index) => ({
    slug: `catalog-${index}`,
    name: `Catalog model ${index}`,
  }));
  const secondaryModels = additionalModels.slice(0, 24).map((model, index) => ({
    ...model,
    name: `Secondary model ${index}`,
  }));
  await using screen = await render(
    <Picker additionalModels={additionalModels} secondaryModels={secondaryModels} />,
  );
  const trigger = screen.getByRole("button", { name: "Fallback model: Original model" });
  (trigger.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const search = page.getByRole("combobox", { name: "Search models..." });
  await expect.element(search).toHaveFocus();
  const listbox = page.getByRole("listbox", { name: "Models" });
  await expect.element(listbox.getByRole("option").first()).toBeVisible();
  const listBounds = listbox.element().getBoundingClientRect();
  const offscreenOptions = listbox
    .getByRole("option")
    .elements()
    .filter((option) => option.getBoundingClientRect().top >= listBounds.bottom);
  // Allow a few rows at the measured viewport edge, but defer the five-row scroll buffer.
  expect(offscreenOptions.length).toBeLessThan(5);

  const laterOption = page.getByRole("option", { name: /^Catalog model 27 ,/ });
  await expect.element(laterOption).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}".repeat(29));
  await expect.element(laterOption).toBeVisible();
  await expect.element(search).toHaveAttribute("aria-activedescendant", laterOption.element().id);
  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("catalog-27");
  await expect
    .element(screen.getByRole("button", { name: "Fallback model: Catalog model 27" }))
    .toHaveFocus();

  await userEvent.keyboard("{Enter}");
  await expect.element(search).toHaveFocus();
  await expect.element(laterOption).toBeInViewport();
  await expect.element(search).toHaveAttribute("aria-activedescendant", laterOption.element().id);

  await search.fill("Catalog model");
  const firstResult = listbox.getByRole("option", { name: /^Catalog model 0 ,/ });
  await expect.element(firstResult).toBeInViewport();
  await search.fill("");
  await userEvent.wheel(listbox, { delta: { y: 10_000 } });
  const lastOption = listbox.getByRole("option", { name: /^Catalog model 59 ,/ });
  await expect.element(lastOption).toBeInViewport();

  await page.getByRole("button", { name: "Secondary provider", exact: true }).click();
  await expect
    .element(listbox.getByRole("option", { name: /^Secondary model 0 ,/ }))
    .toBeInViewport();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await userEvent.wheel(listbox, { delta: { y: 10_000 } });
  await expect.element(lastOption).toBeInViewport();
  await lastOption.click();
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("catalog-59");
});

it("toggles the highlighted model with Shift+Enter", async () => {
  const onToggleModel = vi.fn();
  await using _screen = await render(<Picker onToggleModel={onToggleModel} />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(onToggleModel).toHaveBeenCalledExactlyOnceWith(instanceId, "target");
  await expect.element(search).toBeVisible();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Fallback model: Original model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});
